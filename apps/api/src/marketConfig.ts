import { readFileSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"

export interface TokenLabel {
  symbol: string
  name: string
}

/** Everything that is specific to one underlying RWA. Nothing else in the API names an asset. */
export interface MarketConfig {
  /** Ticker of the priced RWA, shown next to oracle prices. */
  symbol: string
  name: string
  /** CoinGecko coin id used for the spot price and the 30-day volatility seed. */
  coingeckoId: string
  /** Mainnet mint quoted against USDC on Jupiter for the DEX price and depth. */
  dex: { mint: string; decimals: number }
  tokens: { rwa: TokenLabel; long: TokenLabel; short: TokenLabel }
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

/**
 * Loads the market definition named by `MARKET_CONFIG` (a JSON file; relative paths resolve
 * against the repository root).
 */
export function loadMarketConfig(repoRoot: string): MarketConfig {
  const raw = process.env.MARKET_CONFIG?.trim()
  if (!raw) {
    throw new Error(
      "MARKET_CONFIG is not set. Point it at a market config JSON, e.g. apps/program/scripts/markets/<name>.json"
    )
  }
  const path = isAbsolute(raw) ? raw : resolve(repoRoot, raw)
  const cfg = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>

  const decimals = num(path, "dex.decimals", cfg.dex?.decimals)
  if (!Number.isInteger(decimals) || decimals > 18) fail(path, "dex.decimals")
  const longRwa = num(path, "seed.longRwa", cfg.seed?.longRwa)
  if (longRwa <= 0) fail(path, "seed.longRwa")

  return {
    symbol: str(path, "symbol", cfg.symbol),
    name: str(path, "name", cfg.name),
    coingeckoId: str(path, "coingeckoId", cfg.coingeckoId),
    dex: { mint: str(path, "dex.mint", cfg.dex?.mint), decimals },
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
