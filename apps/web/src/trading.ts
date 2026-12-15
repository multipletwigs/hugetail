import type { Market, Side, Tranche, WalletPosition } from "./api";

export const TRANCHES: Tranche[] = ["long", "short", "senior", "mezz"];

/** The price shown to users: the CoinGecko price that every trade settles at. */
export const displayPrice = (m: Market) => m.price.oracleUsd;

export interface TrancheInfo {
  /** Short instrument class shown beside the token. */
  kind: string;
  token: string;
  nav: number;
  buy: string;
  sell: string;
  /** One-line terms, e.g. leverage or yield. */
  terms: string;
  blurb: string;
  /** Exposure multiple on the underlying; null for the yield tranches. */
  leverage: number | null;
}

/** Labels, terms and a description for each tranche of a market. */
export function trancheInfo(m: Market, tranche: Tranche): TrancheInfo {
  const t = m.tranches;
  switch (tranche) {
    case "long":
      return {
        kind: "Long",
        token: t.long.token,
        nav: t.long.navUsd,
        buy: "Buy",
        sell: "Sell",
        terms: `${t.long.leverage.toFixed(2)}× long`,
        blurb: `Leveraged long ${m.symbol}. No margin calls: the pool deleverages itself between 135% and 165% collateral.`,
        leverage: t.long.leverage,
      };
    case "short":
      return {
        kind: "Short",
        token: t.short.token,
        nav: t.short.navUsd,
        buy: "Buy",
        sell: "Sell",
        terms: `${t.short.leverage.toFixed(2)}× short · tgt ${t.short.targetLeverage.toFixed(2)}×`,
        blurb: `Leveraged short ${m.symbol}. Volatility sets a 1.5–2.5× target. Actual leverage can drift between rebalances. All holders share the pool’s exposure.`,
        leverage: t.short.leverage,
      };
    case "senior":
      return {
        kind: "Senior",
        token: t.senior.token,
        nav: t.senior.navUsd,
        buy: "Mint",
        sell: "Redeem",
        terms: `${t.senior.feeAprPct}% fee + ${t.senior.carrySharePct}% carry`,
        blurb: `Senior holders share a ${t.senior.feeAprPct}% fee on financed capital plus ${t.senior.carrySharePct}% of the short pool’s T-bill yield. Idle cash earns no financing fee.`,
        leverage: null,
      };
    case "mezz":
      return {
        kind: "Leveraged Earn",
        token: t.mezz.token,
        nav: t.mezz.navUsd,
        buy: "Mint",
        sell: "Redeem",
        terms: `${t.mezz.carrySharePct}% yield share`,
        blurb: `Leveraged Earn holders split ${t.mezz.carrySharePct}% of the short pool's T-bill yield. Once short holders lose their full stake, further losses reduce your principal.`,
        leverage: null,
      };
  }
}

/** What the order ticket trades against: the paper account or the connected wallet. */
export interface TradingAccount {
  kind: "paper" | "wallet";
  cashUsd: number;
  cashLabel: string;
  position: (marketId: string, tranche: Tranche) => WalletPosition | undefined;
  /** Resolves with a transaction signature for an on-chain swap. */
  trade: (
    marketId: string,
    tranche: Tranche,
    side: Side,
    amount: number
  ) => Promise<string | void>;
  /** Why trades on a market cannot be placed, e.g. no wallet is connected; null when they can. */
  blockedFor: (marketId: string) => string | null;
  /** Link to a confirmed swap, where the cluster has a public explorer. */
  explorerUrl: (signature: string) => string | null;
}

/**
 * Shares a sell can burn without rounding past the balance, to the 6 decimals the server keeps.
 * Rounding to 8 decimals first absorbs float error, so 1.000001 × 1e6 does not floor to 1000000.
 */
export const sellable = (shares: number, fraction = 1) =>
  Math.floor(Math.round(shares * fraction * 1e8) / 100) / 1e6;

/** Display only whole cents that fit in the pool’s microdollar limit. */
function wholeCents(amount: number) {
  return Math.floor(Math.round((amount ?? 0) * 1e6) / 10_000) / 100;
}

export function earnRoom(m: Market) {
  return wholeCents(m.shortPool.earnCapacityUsd);
}

export function shortRoom(m: Market) {
  return wholeCents(m.shortPool.shortCapacityUsd);
}

export function positionStats(position: WalletPosition | undefined) {
  if (
    !position ||
    position.costUsd == null ||
    position.costUsd <= 0 ||
    position.shares <= 0
  )
    return null;
  const pnl = position.valueUsd - position.costUsd;
  return {
    entry: position.costUsd / position.shares,
    pnl,
    pct: (100 * pnl) / position.costUsd,
  };
}

/** Share of total stock debt, including new debt at target leverage for a buy.
 * Selling retires a proportional amount of pool debt. */
export function shortExposure(
  m: Market,
  held: number,
  side: Side,
  amount: number
) {
  const { shortSupply, rwaDebtUsd } = m.shortPool;
  const { navUsd, targetLeverage } = m.tranches.short;
  const current = shortSupply > 0 ? (held / shortSupply) * rwaDebtUsd : 0;
  if (amount <= 0 || navUsd <= 0) return current;
  if (side === "sell")
    return held > 0 ? current * Math.max(0, 1 - amount / held) : 0;
  const minted = amount / navUsd;
  return (
    ((held + minted) / (shortSupply + minted)) *
    (rwaDebtUsd + amount * targetLeverage)
  );
}
