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
  source: "coingecko-pro" | "coingecko-public" | "cached-live"
  /** Time this poll assembled the snapshot, including cached values. */
  fetchedAt: number
  /** Time of the last successful spot fetch in ms. Cache hits and failures keep this unchanged. */
  observedAt: number
  /** Time the live DEX quote was fetched in ms, or 0 once expired. */
  dexObservedAt: number
}

/**
 * Dynamically computes safe pool caps from the live depth estimate (see estimateImpactBps):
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

/** A DEX price older than this no longer counts as live. */
const DEX_QUOTE_MAX_AGE_MS = 60_000
/** CoinGecko refreshes spot prices a few times a minute, so asking more often gains nothing. */
const SPOT_MAX_AGE_MS = 10_000
/**
 * CoinGecko refreshes on-chain prices every few seconds, so the DEX price is re-read at most this
 * often. The public endpoint allows about 30 requests a minute, so it is read less often there.
 */
const DEX_PRICE_MAX_AGE_MS = process.env.COINGECKO_API_KEY?.trim() ? 4_000 : 15_000
/**
 * USDY <-> USDC swap slippage. CoinGecko has no swap quote and USDY's DEX pools do not show its
 * issuer redemptions, so this stays at the program's default (DEFAULT_USDY_SWAP_SLIP_BPS).
 */
const USDY_SWAP_SLIP_BPS = 10
/** Deeper liquidity can lower the depth anchor's impact at most this much (2 = half). */
const MAX_DEPTH_IMPROVEMENT = 2

export interface DexQuote {
  /** On-chain DEX price in USD. */
  usd: number
  /** Total liquidity of the token's Solana pools in USD, when CoinGecko reports it. */
  reserveUsd: number | undefined
}

/**
 * CoinGecko's on-chain DEX price and total pool liquidity (from GeckoTerminal pool data) for every
 * mint, in one request per 30 mints. Mints without a price are omitted. Needs no key: without
 * COINGECKO_API_KEY it uses the public GeckoTerminal endpoint, which has the same response shape.
 */
export async function fetchDexPrices(
  mints: string[],
  signal?: AbortSignal
): Promise<Map<string, DexQuote>> {
  const { base, headers } = onchainEndpoint()
  // The public endpoint takes at most 30 addresses per request; Pro takes 100.
  const chunks: string[][] = []
  for (let i = 0; i < mints.length; i += 30) chunks.push(mints.slice(i, i + 30))
  const timeout = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
    : AbortSignal.timeout(8_000)
  type Attrs = {
    token_prices?: Record<string, string | null>
    total_reserve_in_usd?: Record<string, string | null>
  }
  const pages = await Promise.all(
    chunks.map(async (chunk) => {
      const res = await fetch(
        `${base}/simple/networks/solana/token_price/${chunk.join(",")}?include_total_reserve_in_usd=true`,
        { headers, signal: timeout }
      )
      if (!res.ok) throw new Error(`CoinGecko DEX price HTTP ${res.status}`)
      const body = (await res.json()) as { data?: { attributes?: Attrs } }
      return body.data?.attributes ?? {}
    })
  )
  const pick = (m: Record<string, string | null> | undefined, mint: string) =>
    Number(m?.[mint] ?? m?.[mint.toLowerCase()] ?? NaN)
  const quotes = new Map<string, DexQuote>()
  for (const mint of mints) {
    for (const page of pages) {
      const usd = pick(page.token_prices, mint)
      if (!(Number.isFinite(usd) && usd > 0)) continue
      const reserve = pick(page.total_reserve_in_usd, mint)
      quotes.set(mint, { usd, reserveUsd: Number.isFinite(reserve) && reserve > 0 ? reserve : undefined })
    }
  }
  return quotes
}

/**
 * Price impact in bps of a $1k and a $50k buy, from CoinGecko pool liquidity. CoinGecko has no
 * swap quote, so impact is estimated:
 *  - With a depth anchor in the market config (impact measured once, plus the liquidity then),
 *    the anchor scales with liquidity: half the liquidity gives twice the impact. Deeper liquidity
 *    can lower the impact at most MAX_DEPTH_IMPROVEMENT times, so a liquidity spike cannot
 *    loosen the caps much.
 *  - Without an anchor, a constant-product pool over all the liquidity: impact = trade / (reserve / 2).
 *    This is very conservative for xStocks (8x to 40x above real routed impact on 14 Dec 2026),
 *    so it gives small caps.
 *  - Without liquidity data, the anchor as measured, or 125 bps on $50k.
 */
export function estimateImpactBps(
  depth: MarketConfig["depth"],
  reserveUsd: number | undefined
): { impact1kBps: number; impact50kBps: number } {
  const floors = (i1: number, i50: number) => ({
    impact1kBps: Math.max(5, Math.round(i1)),
    impact50kBps: Math.max(10, Math.round(i50))
  })
  if (depth) {
    const scale = reserveUsd
      ? Math.max(1 / MAX_DEPTH_IMPROVEMENT, depth.reserveUsd / reserveUsd)
      : 1
    return floors(depth.impact1kBps * scale, depth.impact50kBps * scale)
  }
  if (reserveUsd) return floors((20_000 * 1_000) / reserveUsd, (20_000 * 50_000) / reserveUsd)
  return floors(22, 125)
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
 * Live feeds for a set of markets, all from CoinGecko. The spot price (aggregated over many
 * venues) is re-read every few seconds as the reference price. The on-chain DEX price and the
 * total pool liquidity come together in one request for all markets. The liquidity drives the
 * depth estimate, so depth needs no extra requests.
 *
 * The oracle price a market trades at is always the spot price. The DEX price is published
 * beside it for the program's oracle-vs-DEX check. Both come from CoinGecko, so the check
 * compares two CoinGecko views (all venues vs Solana pools), not two providers.
 */
export class FeedSource {
  private readonly cfgs: MarketConfig[]
  private readonly dex = new Map<string, DexQuote & { fetchedAt: number }>()
  private dexReadAt = 0
  private spot: { prices: SpotPrices; fetchedAt: number } | undefined
  private readonly usdy = new UsdyPrice()

  constructor(cfgs: MarketConfig[]) {
    this.cfgs = cfgs
  }

  async poll(signal?: AbortSignal): Promise<Map<string, LiveMarketFeeds>> {
    const [spotResult, dexResult] = await Promise.allSettled([
      this.spot && Date.now() - this.spot.fetchedAt < SPOT_MAX_AGE_MS
        ? Promise.resolve(this.spot.prices)
        : fetchSpotPrices(
            this.cfgs.map((c) => c.coingeckoId),
            signal
          ).then((prices) => {
            this.spot = { prices, fetchedAt: Date.now() }
            return prices
          }),
      Date.now() - this.dexReadAt < DEX_PRICE_MAX_AGE_MS
        ? Promise.resolve(undefined)
        : ((this.dexReadAt = Date.now()),
          fetchDexPrices(
            this.cfgs.map((c) => c.dex.mint),
            signal
          ))
    ])
    // Without any CoinGecko reference yet there is nothing safe to publish.
    if (!this.spot) {
      throw spotResult.status === "rejected" ? spotResult.reason : new Error("No spot prices")
    }
    const spot = this.spot.prices
    if (dexResult.status === "fulfilled" && dexResult.value) {
      const fetchedAt = Date.now()
      for (const cfg of this.cfgs) {
        const quote = dexResult.value.get(cfg.dex.mint)
        if (quote) this.dex.set(cfg.id, { ...quote, fetchedAt })
      }
    }

    const now = Date.now()
    const usdyUsd = this.usdy.next(spot.usdyUsd, now)
    const feeds = new Map<string, LiveMarketFeeds>()
    for (const cfg of this.cfgs) {
      const referenceUsd = spot.rwaUsd.get(cfg.coingeckoId)!
      const quote = this.dex.get(cfg.id)
      // A stale DEX price is never filled in from the reference price (no vacuous divergence pass).
      const live = quote && now - quote.fetchedAt < DEX_QUOTE_MAX_AGE_MS ? quote : undefined
      const dexMidUsd = live?.usd ?? 0
      const dexQuoteLive = dexMidUsd > 0
      // Depth uses the last known liquidity, even when the price itself has gone stale.
      const { impact1kBps, impact50kBps } = estimateImpactBps(cfg.depth, quote?.reserveUsd)
      const rwaUsd = referenceUsd
      feeds.set(cfg.id, {
        rwaUsd,
        rwaPriceE6: toE6(rwaUsd),
        usdyUsd,
        usdyPriceE6: toE6(usdyUsd),
        dexPriceUsd: dexMidUsd,
        dexPriceE6: dexQuoteLive ? toE6(dexMidUsd) : 0n,
        dexImpactBps: impact50kBps,
        dexQuoteLive,
        usdySwapSlipBps: USDY_SWAP_SLIP_BPS,
        oracleVsDexSpreadBps: dexQuoteLive
          ? Math.round(((dexMidUsd - referenceUsd) / referenceUsd) * 10_000)
          : 9_999,
        dynamicCaps: computeDynamicCapsFromDepth(impact1kBps, impact50kBps),
        source:
          spotResult.status === "rejected" ? "cached-live" : spot.isPro ? "coingecko-pro" : "coingecko-public",
        fetchedAt: now,
        observedAt: this.spot.fetchedAt,
        dexObservedAt: live?.fetchedAt ?? 0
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
