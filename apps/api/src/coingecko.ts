import type { MarketConfig } from "./marketConfig.ts"

export interface DynamicLiquidityCaps {
  qMax1PctUsd: number
  stressHaircutFactor: number
  safeTradeUsd: number
  maxLongTvlUsd: number
  maxShortDebtUsd: number
  maxSingleDepositUsd: number
}

export interface LiveMarketFeeds {
  rwaUsd: number
  rwaPriceE6: bigint
  usdyUsd: number
  usdyPriceE6: bigint
  dexPriceUsd: number
  dexPriceE6: bigint
  dexImpactBps: number
  dexQuoteLive: boolean
  usdySwapSlipBps: number
  oracleVsDexSpreadBps: number
  dynamicCaps: DynamicLiquidityCaps
  source: "coingecko-pro+jupiter" | "coingecko-public+jupiter" | "cached-live"
  fetchedAt: number
}

/**
 * Dynamically computes safe pool caps directly from live Jupiter depth:
 *  - Interpolates Q_max(1%) = largest single swap with <= 100 bps impact
 *  - Applies a 0.50x CLMM crash haircut (assumes 50% of CLMM ticks go out-of-range in a gap)
 *  - Max Long TVL = safeTrade / 0.30 (covers a -15% crash rebalance at 150% CR)
 *  - Max Short Debt = min(safeTrade, 0.50 * Max Long TVL) (covers a full Stage-2 unwind)
 *  - Max Single Deposit = 10% of Max Long TVL
 */
export function computeDynamicCapsFromDepth(
  impact1kBps: number,
  impact50kBps: number
): DynamicLiquidityCaps {
  let qMax1PctUsd: number
  if (impact1kBps >= 100) {
    qMax1PctUsd = Math.max(500, Math.round(1_000 * (100 / Math.max(100, impact1kBps))))
  } else if (impact50kBps <= 100) {
    qMax1PctUsd = Math.min(250_000, Math.round(50_000 * (100 / Math.max(10, impact50kBps))))
  } else {
    const slope = Math.max(1, impact50kBps - impact1kBps)
    qMax1PctUsd = Math.round(1_000 + 49_000 * ((100 - impact1kBps) / slope))
  }

  const stressHaircutFactor = 0.5
  const safeTradeUsd = Math.max(2_000, Math.round(qMax1PctUsd * stressHaircutFactor))
  const maxLongTvlUsd = Math.max(10_000, Math.round(safeTradeUsd / 0.3))
  const maxShortDebtUsd = Math.max(3_500, Math.min(safeTradeUsd, Math.round(maxLongTvlUsd * 0.5)))
  const maxSingleDepositUsd = Math.max(500, Math.round(maxLongTvlUsd * 0.1))

  return {
    qMax1PctUsd,
    stressHaircutFactor,
    safeTradeUsd,
    maxLongTvlUsd,
    maxShortDebtUsd,
    maxSingleDepositUsd
  }
}

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const USDY_MINT = "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6"


function toE6(v: number): bigint {
  return BigInt(Math.max(1, Math.round(v * 1_000_000)))
}

function cgEndpoint(): { base: string; headers: Record<string, string>; isPro: boolean } {
  const key = process.env.COINGECKO_API_KEY?.trim()
  if (key) {
    return {
      base: "https://pro-api.coingecko.com/api/v3",
      headers: { "x-cg-pro-api-key": key, accept: "application/json" },
      isPro: true
    }
  }
  return {
    base: "https://api.coingecko.com/api/v3",
    headers: { accept: "application/json" },
    isPro: false
  }
}

/** Earliest time the next Jupiter request may start; requests take turns through this. */
let nextJupiterSlot = 0

/**
 * A Jupiter API request: the keyed endpoint when JUPITER_API_KEY is set, otherwise the keyless one.
 * Both rate-limit per key (a free key allows about 10 requests per 10 seconds), so every request
 * waits its turn at JUPITER_RPS requests a second (default 1). The timeout starts once the request
 * is sent, so time spent queued does not count against it.
 */
async function jupiter(path: string, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const gapMs = 1000 / Math.max(0.1, Number(process.env.JUPITER_RPS ?? "1"))
  const startAt = Math.max(Date.now(), nextJupiterSlot)
  nextJupiterSlot = startAt + gapMs
  if (startAt > Date.now()) await new Promise((r) => setTimeout(r, startAt - Date.now()))
  signal?.throwIfAborted()
  const key = process.env.JUPITER_API_KEY?.trim()
  const timeout = AbortSignal.timeout(timeoutMs)
  return fetch(`${key ? "https://api.jup.ag" : "https://lite-api.jup.ag"}${path}`, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: key ? { "x-api-key": key } : {}
  })
}

async function fetchJupiterRwaMetrics(
  dex: MarketConfig["dex"],
  fallbackSpotUsd: number,
  usdySpotUsd: number,
  signal?: AbortSignal
): Promise<{
  dexMidUsd: number
  impact1kBps: number
  impact50kBps: number
  usdySwapSlipBps: number
  dexQuoteLive: boolean
}> {
  const usdy50kRaw = Math.round((50_000 / Math.max(0.5, usdySpotUsd)) * 1e6)
  const [buy1kRes, sell1kRes, buy50kRes, usdy50kRes] = await Promise.all([
    jupiter(
      `/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${dex.mint}&amount=1000000000&slippageBps=500`,
      8_000,
      signal
    ),
    jupiter(
      `/swap/v1/quote?inputMint=${dex.mint}&outputMint=${USDC_MINT}&amount=${Math.round((1000 / fallbackSpotUsd) * 10 ** dex.decimals)}&slippageBps=500`,
      8_000,
      signal
    ),
    jupiter(
      `/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${dex.mint}&amount=50000000000&slippageBps=500`,
      8_000,
      signal
    ),
    jupiter(
      `/swap/v1/quote?inputMint=${USDY_MINT}&outputMint=${USDC_MINT}&amount=${usdy50kRaw}&slippageBps=500`,
      8_000,
      signal
    )
  ])

  let dexMidUsd = 0
  let dexQuoteLive = false
  let impact1kBps = 22
  if (buy1kRes.ok && sell1kRes.ok) {
    const b = (await buy1kRes.json()) as { outAmount: string; priceImpactPct?: string }
    const s = (await sell1kRes.json()) as { outAmount: string }
    const buyPx = 1000 / (Number(b.outAmount) / 10 ** dex.decimals)
    const sellPx = Number(s.outAmount) / 1e6 / (1000 / fallbackSpotUsd)
    if (Number.isFinite(buyPx) && Number.isFinite(sellPx) && buyPx > 0 && sellPx > 0) {
      dexMidUsd = 0.5 * (buyPx + sellPx)
      dexQuoteLive = true
    }
    const p1k = Number(b.priceImpactPct ?? "0")
    if (Number.isFinite(p1k) && p1k > 0) {
      impact1kBps = Math.max(5, Math.round(p1k * 10_000))
    }
  }

  let impact50kBps = 125
  if (!buy50kRes.ok) {
    console.warn(`Jupiter $50k quote for ${dex.mint} failed (HTTP ${buy50kRes.status}); using 125 bps`)
  } else {
    const q50 = (await buy50kRes.json()) as { priceImpactPct?: string }
    const pct = Number(q50.priceImpactPct ?? "0")
    if (Number.isFinite(pct) && pct > 0) {
      impact50kBps = Math.max(10, Math.round(pct * 10_000))
    }
  }

  let usdySwapSlipBps = 10
  if (usdy50kRes.ok) {
    const qu = (await usdy50kRes.json()) as { priceImpactPct?: string }
    const pct = Number(qu.priceImpactPct ?? "0")
    if (Number.isFinite(pct) && pct >= 0) {
      usdySwapSlipBps = Math.max(1, Math.min(250, Math.ceil(pct * 10_000)))
    }
  }

  return { dexMidUsd, impact1kBps, impact50kBps, usdySwapSlipBps, dexQuoteLive }
}

interface DexMetrics {
  dexMidUsd: number
  impact1kBps: number
  impact50kBps: number
  usdySwapSlipBps: number
  dexQuoteLive: boolean
  fetchedAt: number
}

/** A DEX price or depth quote older than this no longer counts as live. */
const DEX_QUOTE_MAX_AGE_MS = 60_000
/** CoinGecko refreshes spot prices a few times a minute, so asking more often gains nothing. */
const SPOT_MAX_AGE_MS = 10_000
/** Depth quotes cost four Jupiter requests, so one market is re-quoted every this many polls. */
const DEPTH_EVERY_POLLS = 6

/** Jupiter's on-chain USD price for every mint in one request; mints without a price are omitted. */
export async function fetchJupiterPrices(
  mints: string[],
  signal?: AbortSignal
): Promise<Map<string, number>> {
  // The price endpoint takes at most 50 mints per request.
  const chunks: string[][] = []
  for (let i = 0; i < mints.length; i += 50) chunks.push(mints.slice(i, i + 50))
  const pages = await Promise.all(
    chunks.map(async (chunk) => {
      const res = await jupiter(`/price/v3?ids=${chunk.join(",")}`, 4_000, signal)
      if (!res.ok) throw new Error(`Jupiter price HTTP ${res.status}`)
      return (await res.json()) as Record<string, { usdPrice?: number }>
    })
  )
  const data = Object.assign({}, ...pages) as Record<string, { usdPrice?: number }>
  const prices = new Map<string, number>()
  for (const mint of mints) {
    const usd = data[mint]?.usdPrice
    if (typeof usd === "number" && Number.isFinite(usd) && usd > 0) prices.set(mint, usd)
  }
  return prices
}

/** One CoinGecko call for the spot price of every market's RWA plus USDY. */
export async function fetchSpotPrices(
  coinIds: string[],
  signal?: AbortSignal
): Promise<{ usdyUsd: number; rwaUsd: Map<string, number>; isPro: boolean }> {
  const { base, headers, isPro } = cgEndpoint()
  const timeout = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
    : AbortSignal.timeout(8_000)
  const ids = [...coinIds, "ondo-us-dollar-yield"].map(encodeURIComponent).join(",")
  const res = await fetch(`${base}/simple/price?ids=${ids}&vs_currencies=usd&precision=full`, {
    headers,
    signal: timeout
  })
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`)
  const data = (await res.json()) as Record<string, { usd?: number }>
  const usdyUsd = data["ondo-us-dollar-yield"]?.usd
  if (!usdyUsd) throw new Error("Missing live ondo-us-dollar-yield quote")
  const rwaUsd = new Map<string, number>()
  for (const id of coinIds) {
    const usd = data[id]?.usd
    if (!usd) throw new Error(`Missing live ${id} quote`)
    rwaUsd.set(id, usd)
  }
  return { usdyUsd, rwaUsd, isPro }
}

type SpotPrices = Awaited<ReturnType<typeof fetchSpotPrices>>

/** The fastest USDY's price may climb past its previous high: comfortably above T-bill yields. */
const MAX_USDY_GROWTH_PER_YEAR = 0.1
const MS_PER_YEAR = 365 * 86_400_000

/**
 * USDY's market price wobbles around its slowly rising value, and the pools book every new high
 * as yield. This follows the market price freely below the previous high but lets the high
 * itself rise only at a capped rate, so a price blip cannot be paid out as a day's yield at once.
 */
class UsdyPrice {
  private high: { usd: number; at: number } | undefined

  next(marketUsd: number, now: number): number {
    if (!this.high) {
      this.high = { usd: marketUsd, at: now }
      return marketUsd
    }
    const ceiling =
      this.high.usd * (1 + (MAX_USDY_GROWTH_PER_YEAR * (now - this.high.at)) / MS_PER_YEAR)
    const usd = Math.min(marketUsd, ceiling)
    if (usd > this.high.usd) this.high = { usd, at: now }
    return usd
  }
}

/**
 * Live feeds for a set of markets. Every poll takes Jupiter's on-chain price for all markets in
 * one request, so prices move as fast as the poll. CoinGecko spot is re-read every few seconds
 * as the reference price, and Jupiter depth is re-quoted for one market every few polls
 * (round-robin), which keeps the request rate flat as markets are added.
 *
 * The oracle price a market trades at is always CoinGecko's. The Jupiter price is published
 * beside it, so the program's oracle-vs-DEX check compares two independent sources.
 */
export class FeedSource {
  private readonly cfgs: MarketConfig[]
  private readonly dex = new Map<string, DexMetrics>()
  private readonly dexPrice = new Map<string, { usd: number; fetchedAt: number }>()
  private spot: { prices: SpotPrices; fetchedAt: number } | undefined
  private readonly usdy = new UsdyPrice()
  private polls = 0
  private cursor = 0

  constructor(cfgs: MarketConfig[]) {
    this.cfgs = cfgs
  }

  async poll(signal?: AbortSignal): Promise<Map<string, LiveMarketFeeds>> {
    const firstPoll = this.polls++ === 0

    const [spotResult, priceResult] = await Promise.allSettled([
      this.spot && Date.now() - this.spot.fetchedAt < SPOT_MAX_AGE_MS
        ? Promise.resolve(this.spot.prices)
        : fetchSpotPrices(
            this.cfgs.map((c) => c.coingeckoId),
            signal
          ).then((prices) => {
            this.spot = { prices, fetchedAt: Date.now() }
            return prices
          }),
      fetchJupiterPrices(
        this.cfgs.map((c) => c.dex.mint),
        signal
      )
    ])
    // Without any CoinGecko reference yet there is nothing safe to publish.
    if (!this.spot) {
      throw spotResult.status === "rejected" ? spotResult.reason : new Error("No spot prices")
    }
    const spot = this.spot.prices
    if (priceResult.status === "fulfilled") {
      const fetchedAt = Date.now()
      for (const cfg of this.cfgs) {
        const usd = priceResult.value.get(cfg.dex.mint)
        if (usd) this.dexPrice.set(cfg.id, { usd, fetchedAt })
      }
    }

    const due = firstPoll
      ? this.cfgs
      : this.polls % DEPTH_EVERY_POLLS === 0
        ? [this.cfgs[this.cursor++ % this.cfgs.length]!]
        : []
    await Promise.all(
      due.map(async (cfg) => {
        try {
          const jup = await fetchJupiterRwaMetrics(
            cfg.dex,
            spot.rwaUsd.get(cfg.coingeckoId)!,
            spot.usdyUsd,
            signal
          )
          this.dex.set(cfg.id, { ...jup, fetchedAt: Date.now() })
        } catch {
          // Keep the previous quote; its depth figures are reused until the next one lands.
        }
      })
    )

    const now = Date.now()
    const usdyUsd = this.usdy.next(spot.usdyUsd, now)
    const feeds = new Map<string, LiveMarketFeeds>()
    for (const cfg of this.cfgs) {
      const referenceUsd = spot.rwaUsd.get(cfg.coingeckoId)!
      const jup = this.dex.get(cfg.id)
      // The DEX price comes from the price feed, or from the last depth quote's mid as a fallback.
      // It is never filled in from the reference price (no vacuous divergence pass).
      const priced = this.dexPrice.get(cfg.id)
      const dexMidUsd =
        priced && now - priced.fetchedAt < DEX_QUOTE_MAX_AGE_MS
          ? priced.usd
          : jup && jup.dexQuoteLive && now - jup.fetchedAt < DEX_QUOTE_MAX_AGE_MS
            ? jup.dexMidUsd
            : 0
      const dexQuoteLive = dexMidUsd > 0
      const rwaUsd = referenceUsd
      const impact50kBps = jup?.impact50kBps ?? 125
      feeds.set(cfg.id, {
        rwaUsd,
        rwaPriceE6: toE6(rwaUsd),
        usdyUsd,
        usdyPriceE6: toE6(usdyUsd),
        dexPriceUsd: dexMidUsd,
        dexPriceE6: dexQuoteLive ? toE6(dexMidUsd) : 0n,
        dexImpactBps: impact50kBps,
        dexQuoteLive,
        usdySwapSlipBps: jup?.usdySwapSlipBps ?? 10,
        oracleVsDexSpreadBps: dexQuoteLive
          ? Math.round(((dexMidUsd - referenceUsd) / referenceUsd) * 10_000)
          : 9_999,
        dynamicCaps: computeDynamicCapsFromDepth(jup?.impact1kBps ?? 22, impact50kBps),
        source:
          spotResult.status === "rejected"
            ? "cached-live"
            : spot.isPro
              ? "coingecko-pro+jupiter"
              : "coingecko-public+jupiter",
        fetchedAt: now
      })
    }
    return feeds
  }
}

export interface PricePoint {
  /** Unix seconds. */
  time: number
  value: number
}

const historyCache = new Map<string, { at: number; points: PricePoint[] }>()

/** CoinGecko price history for a chart: 5-minute points for 1 day, hourly up to 90 days. */
export async function fetchPriceHistory(coinId: string, days: number): Promise<PricePoint[]> {
  const key = `${coinId}:${days}`
  const hit = historyCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.points

  const { base, headers } = cgEndpoint()
  const res = await fetch(
    `${base}/coins/${encodeURIComponent(coinId)}/market_chart?vs_currency=usd&days=${days}`,
    { headers, signal: AbortSignal.timeout(10_000) }
  )
  if (!res.ok) {
    if (hit) return hit.points
    throw new Error(`CoinGecko history HTTP ${res.status}`)
  }
  const data = (await res.json()) as { prices?: [number, number][] }
  const points: PricePoint[] = []
  for (const [ms, value] of data.prices ?? []) {
    const time = Math.floor(ms / 1000)
    if (!Number.isFinite(value) || value <= 0) continue
    if (points.length > 0 && time <= points[points.length - 1]!.time) continue
    points.push({ time, value })
  }
  historyCache.set(key, { at: Date.now(), points })
  return points
}

/** Computes REAL trailing 30-day EWMA daily variance (`ewmaVarE12`) from live CoinGecko market_chart. */
export async function fetchReal30dEwmaVarE12(coinId: string): Promise<{
  ewmaVarE12: bigint
  annVolPct: number
  points: number
}> {
  const { base, headers } = cgEndpoint()
  const res = await fetch(
    `${base}/coins/${encodeURIComponent(coinId)}/market_chart?vs_currency=usd&days=30&interval=daily`,
    { headers, signal: AbortSignal.timeout(10_000) }
  )
  if (!res.ok) {
    throw new Error(`CoinGecko 30d history HTTP ${res.status}`)
  }
  const data = (await res.json()) as { prices?: [number, number][] }
  const prices = (data.prices ?? []).map((p) => p[1]).filter((x) => Number.isFinite(x) && x > 0)
  if (prices.length < 5) {
    throw new Error(`Insufficient 30d CoinGecko history points for ${coinId}`)
  }

  const rets: number[] = []
  for (let i = 1; i < prices.length; i++) {
    rets.push(Math.log(prices[i]! / prices[i - 1]!))
  }
  let ewmaVar = rets.reduce((acc, r) => acc + r * r, 0) / rets.length
  for (const r of rets) {
    ewmaVar = 0.92 * ewmaVar + 0.08 * r * r
  }
  const clamped = Math.max(25e-6, Math.min(9e-3, ewmaVar))
  const annVolPct = Math.sqrt(clamped * 252) * 100
  return {
    ewmaVarE12: BigInt(Math.round(clamped * 1_000_000_000_000)),
    annVolPct: Number(annVolPct.toFixed(1)),
    points: prices.length
  }
}

/** CoinGecko's on-chain (DEX pool) API: under the Pro key when there is one, GeckoTerminal otherwise. */
function onchainEndpoint(): { base: string; headers: Record<string, string> } {
  const { base, headers, isPro } = cgEndpoint()
  return isPro
    ? { base: `${base}/onchain`, headers }
    : { base: "https://api.geckoterminal.com/api/v2", headers: { accept: "application/json" } }
}

/** Address of the token's Solana pool with the most liquidity, if it has one. */
export async function fetchTopPool(mint: string): Promise<string | undefined> {
  const { base, headers } = onchainEndpoint()
  const res = await fetch(`${base}/networks/solana/tokens/${mint}/pools?page=1`, {
    headers,
    signal: AbortSignal.timeout(10_000)
  })
  if (!res.ok) throw new Error(`CoinGecko pools HTTP ${res.status}`)
  const data = (await res.json()) as {
    data?: { attributes?: { address?: string; reserve_in_usd?: string } }[]
  }
  let best: { address: string; liquidity: number } | undefined
  for (const pool of data.data ?? []) {
    const address = pool.attributes?.address
    const liquidity = Number(pool.attributes?.reserve_in_usd ?? "0")
    if (address && (!best || liquidity > best.liquidity)) best = { address, liquidity }
  }
  return best?.address
}

/** One OHLC candle, stamped at its open (unix seconds). */
export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
}

const poolCandleCache = new Map<string, { at: number; candles: Candle[] }>()

/** A DEX pool's OHLC candles in USD, oldest first, each stamped at its open. */
export async function fetchPoolCandles(
  pool: string,
  timeframe: "minute" | "hour",
  aggregate: number,
  limit: number
): Promise<Candle[]> {
  const key = `${pool}:${timeframe}:${aggregate}:${limit}`
  const hit = poolCandleCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.candles

  const { base, headers } = onchainEndpoint()
  const res = await fetch(
    `${base}/networks/solana/pools/${pool}/ohlcv/${timeframe}?aggregate=${aggregate}&limit=${limit}&currency=usd`,
    { headers, signal: AbortSignal.timeout(10_000) }
  )
  if (!res.ok) {
    if (hit) return hit.candles
    throw new Error(`CoinGecko pool history HTTP ${res.status}`)
  }
  const data = (await res.json()) as {
    data?: { attributes?: { ohlcv_list?: number[][] } }
  }
  const candles = (data.data?.attributes?.ohlcv_list ?? [])
    .map(([time, open, high, low, close]) => ({
      time: time!,
      open: open!,
      high: high!,
      low: low!,
      close: close!
    }))
    .filter((c) => [c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v) && v > 0))
    .sort((a, b) => a.time - b.time)
  poolCandleCache.set(key, { at: Date.now(), candles })
  return candles
}

/** Closing prices of a DEX pool's candles, oldest first, each stamped at its candle's close. */
export async function fetchPoolHistory(
  pool: string,
  timeframe: "minute" | "hour",
  aggregate: number,
  limit: number
): Promise<PricePoint[]> {
  const candleSecs = (timeframe === "minute" ? 60 : 3_600) * aggregate
  const candles = await fetchPoolCandles(pool, timeframe, aggregate, limit)
  return candles.map((c) => ({ time: c.time + candleSecs, value: c.close }))
}
