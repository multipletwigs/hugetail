import {
  fetchPoolHistory,
  fetchPriceHistory,
  type Candle,
  type PricePoint
} from "./coingecko.ts"
import type { PriceTick } from "./keeper.ts"

/**
 * Chart ranges. Every range is served on an even time grid of `bucketSecs`, built from CoinGecko
 * history up to the first tick this server recorded and from the recorded ticks after that, so the
 * client can keep extending the same grid from the live stream. The oracle line's history is the
 * coin's price; the DEX line's history is the candles of the token's most liquid pool.
 */
export const RANGES = {
  "1h": { spanSecs: 3_600, bucketSecs: 15, coingeckoDays: 1, pool: ["minute", 1, 60] },
  "1d": { spanSecs: 86_400, bucketSecs: 300, coingeckoDays: 1, pool: ["minute", 5, 288] },
  "7d": { spanSecs: 7 * 86_400, bucketSecs: 3_600, coingeckoDays: 7, pool: ["hour", 1, 168] },
  "30d": { spanSecs: 30 * 86_400, bucketSecs: 3_600, coingeckoDays: 30, pool: ["hour", 1, 720] }
} as const

export type RangeKey = keyof typeof RANGES

export interface SeriesPoint {
  /** Unix seconds, aligned to the range's bucket. */
  time: number
  /** Oracle price. */
  value: number
  /** DEX price, for buckets with pool history or a recorded CoinGecko DEX price. */
  dex?: number
}

/**
 * Reads a time-sorted series at increasing times: interpolates between the neighbouring
 * observations, holds the last one at the live edge, and is undefined before the first.
 */
function sampler(source: PricePoint[]): (time: number) => number | undefined {
  let i = 0
  return (time) => {
    if (source.length === 0 || time < source[0]!.time) return undefined
    while (i + 1 < source.length && source[i + 1]!.time <= time) i++
    const a = source[i]!
    const b = source[i + 1]
    return b ? a.value + ((b.value - a.value) * (time - a.time)) / (b.time - a.time) : a.value
  }
}

export async function buildSeries(
  coinId: string,
  dexPool: string | undefined,
  range: RangeKey,
  ticks: readonly PriceTick[]
): Promise<{ bucketSecs: number; points: SeriesPoint[] }> {
  const { spanSecs, bucketSecs, coingeckoDays, pool } = RANGES[range]
  const firstTickTime = ticks[0]?.time ?? Number.POSITIVE_INFINITY
  const none = (): PricePoint[] => []

  // Either history source failing still leaves the recorded ticks to draw.
  const [oracleHistory, dexHistory] = await Promise.all([
    fetchPriceHistory(coinId, coingeckoDays).catch(none),
    dexPool ? fetchPoolHistory(dexPool, pool[0], pool[1], pool[2]).catch(none) : none()
  ])
  const before = (p: PricePoint) => p.time < firstTickTime
  const oracleAt = sampler([
    ...oracleHistory.filter(before),
    ...ticks.map((t) => ({ time: t.time, value: t.rwaUsd }))
  ])
  const dexAt = sampler([
    ...dexHistory.filter(before),
    ...ticks.filter((t) => t.dexPriceUsd > 0).map((t) => ({ time: t.time, value: t.dexPriceUsd }))
  ])

  const end = Math.floor(Date.now() / 1000 / bucketSecs) * bucketSecs
  const points: SeriesPoint[] = []
  for (let time = end - spanSecs; time <= end; time += bucketSecs) {
    const value = oracleAt(time)
    if (value === undefined) continue
    const dex = dexAt(time)
    points.push(dex === undefined ? { time, value } : { time, value, dex })
  }
  return { bucketSecs, points }
}

/**
 * Candle charts. Each range has its own candle size; the pool timeframe fetches DEX candles of
 * exactly that size.
 */
export const CANDLE_RANGES = {
  "1h": { spanSecs: 3_600, candleSecs: 60, coingeckoDays: 1, pool: ["minute", 1, 60] },
  "1d": { spanSecs: 86_400, candleSecs: 900, coingeckoDays: 1, pool: ["minute", 15, 96] },
  "7d": { spanSecs: 7 * 86_400, candleSecs: 3_600, coingeckoDays: 7, pool: ["hour", 1, 168] },
  "30d": { spanSecs: 30 * 86_400, candleSecs: 14_400, coingeckoDays: 30, pool: ["hour", 4, 180] }
} as const

/**
 * Folds time-sorted prices into candles of `candleSecs`, stamped at each candle's open. Each
 * candle opens at the previous candle's close, so the candles join up with no gaps between them.
 */
function toCandles(points: readonly PricePoint[], candleSecs: number): Candle[] {
  const candles: Candle[] = []
  for (const { time, value } of points) {
    const open = Math.floor(time / candleSecs) * candleSecs
    const last = candles[candles.length - 1]
    if (last && last.time === open) {
      last.high = Math.max(last.high, value)
      last.low = Math.min(last.low, value)
      last.close = value
    } else {
      const o = last?.close ?? value
      candles.push({ time: open, open: o, high: Math.max(o, value), low: Math.min(o, value), close: value })
    }
  }
  return candles
}

/**
 * OHLC candles of the market price (CoinGecko spot, the price trades settle at), from the start
 * of the range up to the live candle. Before the first tick this server recorded they are
 * CoinGecko's price history folded into candles; from then on they are built from the recorded
 * ticks, so the chart shows exactly what the keeper saw, shocks included. Candles with no price
 * carry the previous close, keeping the grid even.
 */
export async function buildCandles(
  coinId: string,
  dexPool: string | undefined,
  range: RangeKey,
  ticks: readonly PriceTick[]
): Promise<{ candleSecs: number; candles: Candle[] }> {
  const { spanSecs, candleSecs, coingeckoDays } = CANDLE_RANGES[range]
  const firstTickTime = ticks[0]?.time ?? Number.POSITIVE_INFINITY
  const firstTickCandle = Math.floor(firstTickTime / candleSecs) * candleSecs

  void dexPool // The chart shows one price: the market price, not the DEX pool's.
  const priceHistory = await fetchPriceHistory(coinId, coingeckoDays).catch((): PricePoint[] => [])
  const history = toCandles(priceHistory, candleSecs)
  const live = toCandles(
    ticks.map((t) => ({ time: t.time, value: t.rwaUsd })),
    candleSecs
  )

  const byTime = new Map<number, Candle>()
  for (const c of history) if (c.time <= firstTickCandle) byTime.set(c.time, c)
  for (const c of live) {
    // The candle the recording started in keeps its earlier open, high and low.
    const earlier = byTime.get(c.time)
    byTime.set(
      c.time,
      earlier
        ? {
            time: c.time,
            open: earlier.open,
            high: Math.max(earlier.high, c.high),
            low: Math.min(earlier.low, c.low),
            close: c.close
          }
        : c
    )
  }

  const end = Math.floor(Date.now() / 1000 / candleSecs) * candleSecs
  const start = end - spanSecs + candleSecs
  // Empty candles at the start of the range carry the last close before it.
  let prevClose: number | undefined
  let prevTime = Number.NEGATIVE_INFINITY
  for (const [time, c] of byTime) {
    if (time < start && time > prevTime) {
      prevTime = time
      prevClose = c.close
    }
  }
  const candles: Candle[] = []
  for (let time = start; time <= end; time += candleSecs) {
    let c = byTime.get(time)
    if (!c && prevClose !== undefined) {
      c = { time, open: prevClose, high: prevClose, low: prevClose, close: prevClose }
    }
    if (!c) continue
    // Every candle opens at the previous close, also where history and live ticks meet.
    if (prevClose !== undefined) {
      c = {
        ...c,
        open: prevClose,
        high: Math.max(c.high, prevClose),
        low: Math.min(c.low, prevClose)
      }
    }
    prevClose = c.close
    candles.push({ ...c })
  }
  return { candleSecs, candles }
}
