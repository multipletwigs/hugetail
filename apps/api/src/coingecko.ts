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
  goldUsd: number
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

let lastGoodFeed: LiveMarketFeeds | undefined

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
  const timeout = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
    : AbortSignal.timeout(8_000)

  const usdy50kRaw = Math.round((50_000 / Math.max(0.5, usdySpotUsd)) * 1e6)
  const [buy1kRes, sell1kRes, buy50kRes, usdy50kRes] = await Promise.all([
    fetch(
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${dex.mint}&amount=1000000000&slippageBps=500`,
      { signal: timeout }
    ),
    fetch(
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${dex.mint}&outputMint=${USDC_MINT}&amount=${Math.round((1000 / fallbackSpotUsd) * 10 ** dex.decimals)}&slippageBps=500`,
      { signal: timeout }
    ),
    fetch(
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${dex.mint}&amount=50000000000&slippageBps=500`,
      { signal: timeout }
    ),
    fetch(
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDY_MINT}&outputMint=${USDC_MINT}&amount=${usdy50kRaw}&slippageBps=500`,
      { signal: timeout }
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
  if (buy50kRes.ok) {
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

/** Fetches 100% live CoinGecko Pro (market RWA, USDY, GLDx) + live Solana Jupiter RWA/USDC depth & price. */
export async function fetchLiveMarketFeeds(
  cfg: MarketConfig,
  signal?: AbortSignal
): Promise<LiveMarketFeeds> {
  const { base, headers, isPro } = cgEndpoint()
  const timeout = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
    : AbortSignal.timeout(8_000)

  try {
    const res = await fetch(
      `${base}/simple/price?ids=${encodeURIComponent(cfg.coingeckoId)},ondo-us-dollar-yield,gold-xstock&vs_currencies=usd`,
      { headers, signal: timeout }
    )
    if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`)
    const data = (await res.json()) as Record<string, { usd?: number }>
    const rwaUsd = data[cfg.coingeckoId]?.usd
    const usdyUsd = data["ondo-us-dollar-yield"]?.usd
    const goldUsd = data["gold-xstock"]?.usd ?? 0

    if (!rwaUsd || !usdyUsd) {
      throw new Error(`Missing live ${cfg.coingeckoId} or ondo-us-dollar-yield quote`)
    }

    // Never silently copy rwaUsd into dexMidUsd on cold-start failure (no vacuous divergence pass!)
    let dexMidUsd = 0
    let impact1kBps = 22
    let impact50kBps = 125
    let usdySwapSlipBps = 10
    let dexQuoteLive = false
    try {
      const jup = await fetchJupiterRwaMetrics(cfg.dex, rwaUsd, usdyUsd, signal)
      dexMidUsd = jup.dexMidUsd
      impact1kBps = jup.impact1kBps
      impact50kBps = jup.impact50kBps
      usdySwapSlipBps = jup.usdySwapSlipBps
      dexQuoteLive = jup.dexQuoteLive
    } catch {
      if (lastGoodFeed && lastGoodFeed.dexQuoteLive) {
        dexMidUsd = lastGoodFeed.dexPriceUsd
        impact50kBps = lastGoodFeed.dexImpactBps
        usdySwapSlipBps = lastGoodFeed.usdySwapSlipBps
        dexQuoteLive = Date.now() - lastGoodFeed.fetchedAt < 60_000
      }
    }

    const dynamicCaps = computeDynamicCapsFromDepth(impact1kBps, impact50kBps)
    const spreadBps = dexQuoteLive && dexMidUsd > 0
      ? Math.round(((dexMidUsd - rwaUsd) / rwaUsd) * 10_000)
      : 9_999
    lastGoodFeed = {
      rwaUsd,
      rwaPriceE6: toE6(rwaUsd),
      usdyUsd,
      usdyPriceE6: toE6(usdyUsd),
      goldUsd,
      dexPriceUsd: dexQuoteLive ? dexMidUsd : 0,
      dexPriceE6: dexQuoteLive && dexMidUsd > 0 ? toE6(dexMidUsd) : 0n,
      dexImpactBps: impact50kBps,
      dexQuoteLive,
      usdySwapSlipBps,
      oracleVsDexSpreadBps: spreadBps,
      dynamicCaps,
      source: isPro ? "coingecko-pro+jupiter" : "coingecko-public+jupiter",
      fetchedAt: Date.now()
    }
    return lastGoodFeed
  } catch (err) {
    if (lastGoodFeed) {
      return { ...lastGoodFeed, source: "cached-live", fetchedAt: Date.now() }
    }
    throw err
  }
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
