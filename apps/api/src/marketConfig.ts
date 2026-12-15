import { readFileSync } from "node:fs"
import { basename, resolve } from "node:path"

export interface TokenLabel {
  symbol: string
  name: string
}

/** Everything that is specific to one underlying RWA. Nothing else in the API names an asset. */
export interface MarketConfig {
  /** URL-safe key for the market, taken from the config file name. */
  id: string
  /** Ticker of the priced RWA, shown next to oracle prices. */
  symbol: string
  name: string
  /** CoinGecko coin id used for the spot price and the 30-day volatility seed. */
  coingeckoId: string
  /** Mainnet mint whose CoinGecko on-chain price and pool liquidity give the DEX price and depth. */
  dex: { mint: string; decimals: number }
  /**
   * Depth anchor: the price impact of a $1k and a $50k buy, measured once, and the total pool
   * liquidity at that time. The keeper scales it with live CoinGecko liquidity. Without it, the
   * keeper uses a conservative estimate from liquidity alone.
   */
  depth?: { impact1kBps: number; impact50kBps: number; reserveUsd: number; measuredAt?: string }
  tokens: { rwa: TokenLabel; long: TokenLabel; short: TokenLabel }
  /** Address of the deployed `Market` account. When set (with a keeper key), the keeper drives it on-chain. */
  marketAddress?: string
  /** Opening balances for the paper-trade market, in whole tokens / whole USD. */
  seed: {
    longRwa: number
    shortBorrowRwa: number
    deskRwaReserve: number
    deskUsdcReserve: number
  }
}

function fail(path: string, field: string): never {
  throw new Error(`Market config ${path}: "${field}" is missing or invalid`)
}

function str(path: string, field: string, v: unknown): string {
  return typeof v === "string" && v.length > 0 ? v : fail(path, field)
}

function num(path: string, field: string, v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fail(path, field)
}

function label(path: string, field: string, v: unknown): TokenLabel {
  const o = (v ?? {}) as Record<string, unknown>
  return {
    symbol: str(path, `${field}.symbol`, o.symbol),
    name: str(path, `${field}.name`, o.name)
  }
}

// One ordered list for the terminal, paper mode and the Surfpool launch scripts.
const DEMO_MARKETS = ["nvdax", "aaplx", "tslax", "spyx", "qqqx", "googlx", "metax", "crclx"]

export function marketConfigPaths(repoRoot: string): string[] {
  const raw = process.env.MARKET_CONFIGS ?? process.env.MARKET_CONFIG
  const files = raw === undefined
    ? DEMO_MARKETS.map((id) => `apps/program/scripts/markets/${id}.json`)
    : raw.split(",").map((entry) => entry.trim()).filter(Boolean)
  if (!files.length) throw new Error("MARKET_CONFIGS must list at least one market")
  return files.map((file) => resolve(repoRoot, file))
}

export function loadMarketConfigs(repoRoot: string): MarketConfig[] {
  const configs = marketConfigPaths(repoRoot).map(loadMarketConfig)
  const ids = new Set(configs.map((c) => c.id))
  if (ids.size !== configs.length) {
    throw new Error("MARKET_CONFIGS lists two files with the same name")
  }
  if (new Set(configs.map((c) => c.dex.mint)).size !== configs.length) {
    throw new Error("MARKET_CONFIGS lists the same underlying mint twice")
  }
  return configs
}

function loadMarketConfig(path: string): MarketConfig {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>

  const decimals = num(path, "dex.decimals", cfg.dex?.decimals)
  if (!Number.isInteger(decimals) || decimals > 18) fail(path, "dex.decimals")
  const longRwa = num(path, "seed.longRwa", cfg.seed?.longRwa)
  if (longRwa <= 0) fail(path, "seed.longRwa")

  return {
    id: basename(path).replace(/\.json$/i, ""),
    marketAddress: typeof cfg.marketAddress === "string" ? cfg.marketAddress : undefined,
    symbol: str(path, "symbol", cfg.symbol),
    name: str(path, "name", cfg.name),
    coingeckoId: str(path, "coingeckoId", cfg.coingeckoId),
    dex: { mint: str(path, "dex.mint", cfg.dex?.mint), decimals },
    depth:
      cfg.depth === undefined
        ? undefined
        : {
            impact1kBps: num(path, "depth.impact1kBps", cfg.depth.impact1kBps),
            impact50kBps: num(path, "depth.impact50kBps", cfg.depth.impact50kBps),
            reserveUsd:
              num(path, "depth.reserveUsd", cfg.depth.reserveUsd) || fail(path, "depth.reserveUsd"),
            measuredAt: typeof cfg.depth.measuredAt === "string" ? cfg.depth.measuredAt : undefined
          },
    tokens: {
      rwa: label(path, "tokens.rwa", cfg.tokens?.rwa),
      long: label(path, "tokens.long", cfg.tokens?.long),
      short: label(path, "tokens.short", cfg.tokens?.short)
    },
    seed: {
      longRwa,
      shortBorrowRwa: num(path, "seed.shortBorrowRwa", cfg.seed?.shortBorrowRwa),
      deskRwaReserve: num(path, "seed.deskRwaReserve", cfg.seed?.deskRwaReserve),
      deskUsdcReserve: num(path, "seed.deskUsdcReserve", cfg.seed?.deskUsdcReserve)
    }
  }
}
