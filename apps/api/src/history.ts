import { fetchPoolHistory, fetchPriceHistory, type PricePoint } from "./coingecko.ts"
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
  /** DEX price, for buckets with pool history or a recorded Jupiter quote. */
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
