// CoinGecko API client and the risk math built on its onchain (GeckoTerminal) data.
// The price feeds the pool calculation. The risk report is advice only:
// it suggests limits, but it does not move funds or act as an on-chain oracle.

// Plans: "pro" (Analyst and up), "demo" (free key), or "public" (no key, low rate limit).
const key = process.env.COINGECKO_API_KEY
const plan = !key ? "public" : process.env.COINGECKO_PLAN === "demo" ? "demo" : "pro"
const baseUrl = plan === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3"
const keyHeader = plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"
const network = "solana"

export class CoinGeckoError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function cg(path: string, signal: AbortSignal, opts: { needsKey?: boolean } = {}): Promise<any> {
  if (opts.needsKey && !key) throw new CoinGeckoError("This data needs COINGECKO_API_KEY", 503)
  const headers: Record<string, string> = { accept: "application/json" }
  if (key) headers[keyHeader] = key
  const res = await fetch(`${baseUrl}${path}`, {
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
  })
  if (res.status === 404) throw new CoinGeckoError("Token or pool not found on CoinGecko", 404)
  if (res.status === 429) throw new CoinGeckoError("CoinGecko rate limit reached, try again soon", 429)
  if (!res.ok) throw new CoinGeckoError(`CoinGecko returned ${res.status}`, 502)
  return res.json()
}

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN
  return Number.isFinite(n) ? n : null
}

/** A Solana mint is base58, 32 to 44 characters. */
export const isMint = (s: string | undefined): s is string => !!s && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)

export interface TokenPrice {
  mint: string
  priceUsd: number
  marketCapUsd: number | null
  volume24hUsd: number | null
  source: "coingecko"
  fetchedAt: string
}

/** USD price of a Solana token by mint. This is the P in V = C·P + U. Works without a key. */
export async function getTokenPrice(mint: string, signal: AbortSignal): Promise<TokenPrice> {
  const body = await cg(
    `/simple/token_price/${network}?contract_addresses=${mint}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true`,
    signal
  )
  const t = body?.[mint] ?? body?.[mint.toLowerCase()] ?? {}
  const priceUsd = num(t.usd)
  if (priceUsd === null) throw new CoinGeckoError("CoinGecko has no price for this token", 404)
  return {
    mint,
    priceUsd,
    marketCapUsd: num(t.usd_market_cap),
    volume24hUsd: num(t.usd_24h_vol),
    source: "coingecko",
    fetchedAt: new Date().toISOString()
  }
}

export interface XStock {
  id: string
  symbol: string
  name: string
  mint: string | null
  priceUsd: number | null
  change24hPct: number | null
  marketCapUsd: number | null
  volume24hUsd: number | null
}

// Coin id -> Solana mint. The full coin list is large, so the server keeps it for 24 hours.
let mintCache: { at: number; map: Map<string, string> } | null = null

async function solanaMints(signal: AbortSignal): Promise<Map<string, string>> {
  if (mintCache && Date.now() - mintCache.at < 86_400_000) return mintCache.map
  const list: any[] = await cg("/coins/list?include_platform=true", signal)
  const map = new Map<string, string>()
  for (const c of list) if (c?.platforms?.solana) map.set(c.id, c.platforms.solana)
  mintCache = { at: Date.now(), map }
  return map
}

/** Largest xStocks (tokenized stocks on Solana) by market cap, with their mints. Works without a key. */
export async function getTopXStocks(limit: number, signal: AbortSignal): Promise<XStock[]> {
  const [markets, mints] = await Promise.all([
    cg(`/coins/markets?vs_currency=usd&category=xstocks-ecosystem&order=market_cap_desc&per_page=${limit}&page=1`, signal),
    solanaMints(signal)
  ])
  return (Array.isArray(markets) ? markets : []).map((c: any) => ({
    id: c.id,
    symbol: String(c.symbol ?? "").toUpperCase(),
    name: c.name,
    mint: mints.get(c.id) ?? null,
    priceUsd: num(c.current_price),
    change24hPct: num(c.price_change_percentage_24h),
    marketCapUsd: num(c.market_cap),
    volume24hUsd: num(c.total_volume)
  }))
}

/** Annualised volatility of daily closes (oldest first). Onchain tokens trade every day, so it uses 365. */
export function annualisedVolatility(closes: number[]): number | null {
  const r: number[] = []
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) r.push(Math.log(closes[i] / closes[i - 1]))
  }
  if (r.length < 2) return null
  const mean = r.reduce((s, x) => s + x, 0) / r.length
  const variance = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1)
  return Math.sqrt(variance) * Math.sqrt(365)
}

/** Largest fall from a peak, as a fraction (0.25 = 25%). Closes are oldest first. */
export function maxDrawdown(closes: number[]): number | null {
  if (closes.length < 2) return null
  let peak = closes[0]
  let worst = 0
  for (const c of closes) {
    peak = Math.max(peak, c)
    if (peak > 0) worst = Math.max(worst, (peak - c) / peak)
  }
  return worst
}

export type RiskLevel = "low" | "medium" | "high"

export interface RiskInputs {
  liquidityUsd: number | null
  volume24hUsd: number | null
  volatility: number | null
  drawdown: number | null
}

export interface RiskAdvice {
  level: RiskLevel
  reasons: string[]
  /** Largest single mint the pool should accept, in USD. About 2% of DEX liquidity keeps the rebalance swap small. */
  maxMintUsd: number | null
  /** Suggested target leverage for the x token. Lower when the token moves more. */
  targetLeverage: number
  /** True when the data is too thin to trust. The pool should pause new mints. */
  pauseMints: boolean
}

// The thresholds are first guesses for tokenized stocks. Tune them with real data.
export function adviseRisk(i: RiskInputs): RiskAdvice {
  const reasons: string[] = []
  let score = 0
  if (i.liquidityUsd === null || i.liquidityUsd < 10_000) {
    reasons.push("DEX liquidity is below $10k or unknown")
    score += 3
  } else if (i.liquidityUsd < 100_000) {
    reasons.push("DEX liquidity is below $100k")
    score += 1
  }
  if (i.volatility === null) {
    reasons.push("Not enough price history to measure volatility")
    score += 2
  } else if (i.volatility > 0.8) {
    reasons.push(`Volatility is high (${(i.volatility * 100).toFixed(0)}% a year)`)
    score += 2
  } else if (i.volatility > 0.4) {
    reasons.push(`Volatility is medium (${(i.volatility * 100).toFixed(0)}% a year)`)
    score += 1
  }
  if (i.drawdown !== null && i.drawdown > 0.3) {
    reasons.push(`Price fell ${(i.drawdown * 100).toFixed(0)}% from its peak in the window`)
    score += 1
  }
  if (i.volume24hUsd !== null && i.volume24hUsd < 1_000) {
    reasons.push("24h volume is below $1k")
    score += 1
  }
  const level: RiskLevel = score >= 3 ? "high" : score >= 1 ? "medium" : "low"
  return {
    level,
    reasons,
    maxMintUsd: i.liquidityUsd === null ? null : Math.floor(i.liquidityUsd * 0.02),
    targetLeverage: level === "low" ? 2 : level === "medium" ? 1.5 : 1.2,
    pauseMints: i.liquidityUsd === null || i.liquidityUsd < 10_000 || i.volatility === null
  }
}

export interface RiskReport extends RiskInputs {
  mint: string
  pool: { address: string; name: string | null } | null
  days: number
  advice: RiskAdvice
  advisoryOnly: true
  source: "coingecko"
  fetchedAt: string
}

/** Risk report from the token's deepest Solana pool and its daily candles. */
export async function getRiskReport(mint: string, days: number, signal: AbortSignal): Promise<RiskReport> {
  const pools = await cg(`/onchain/networks/${network}/tokens/${mint}/pools?page=1`, signal, { needsKey: true })
  const list: any[] = Array.isArray(pools?.data) ? pools.data : []
  const top = list
    .map((p) => ({ p, liq: num(p?.attributes?.reserve_in_usd) ?? 0 }))
    .sort((a, b) => b.liq - a.liq)[0]?.p

  let closes: number[] = []
  if (top?.attributes?.address) {
    const ohlcv = await cg(
      `/onchain/networks/${network}/pools/${top.attributes.address}/ohlcv/day?limit=${days}&currency=usd&token=${mint}`,
      signal,
      { needsKey: true }
    )
    const rows: unknown[][] = ohlcv?.data?.attributes?.ohlcv_list ?? []
    // Rows are [time, open, high, low, close, volume], newest first.
    closes = rows
      .map((row) => ({ t: num(row[0]) ?? 0, c: num(row[4]) }))
      .filter((x): x is { t: number; c: number } => x.c !== null)
      .sort((a, b) => a.t - b.t)
      .map((x) => x.c)
  }

  // Sum liquidity and volume over every pool of the token, not only the top one.
  const sum = (pick: (p: any) => unknown) =>
    list.length === 0 ? null : list.reduce((s, p) => s + (num(pick(p)) ?? 0), 0)
  const inputs: RiskInputs = {
    liquidityUsd: sum((p) => p?.attributes?.reserve_in_usd),
    volume24hUsd: sum((p) => p?.attributes?.volume_usd?.h24),
    volatility: annualisedVolatility(closes),
    drawdown: maxDrawdown(closes)
  }
  return {
    mint,
    pool: top ? { address: top.attributes.address, name: top.attributes.name ?? null } : null,
    days,
    ...inputs,
    advice: adviseRisk(inputs),
    advisoryOnly: true,
    source: "coingecko",
    fetchedAt: new Date().toISOString()
  }
}
