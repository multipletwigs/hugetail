import type { Market, Side, Tranche } from "./api";

export const TRANCHES: Tranche[] = ["long", "short", "senior", "mezz"];

/** The price shown to users: the live DEX price, or the oracle price when there is no quote. */
export const displayPrice = (m: Market) =>
  m.price.dexQuoteLive && m.price.dexUsd > 0
    ? m.price.dexUsd
    : m.price.oracleUsd;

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
        blurb: `Leveraged short ${m.symbol}. Leverage follows volatility within 1.5–2.5×; collateral earns T-bill yield.`,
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
        blurb: `Dollar token backed by the long pool. Earns a ${t.senior.feeAprPct}% APR leverage fee plus ${t.senior.carrySharePct}% of the short pool's T-bill yield.`,
        leverage: null,
      };
    case "mezz":
      return {
        kind: "Mezz",
        token: t.mezz.token,
        nav: t.mezz.navUsd,
        buy: "Mint",
        sell: "Redeem",
        terms: `${t.mezz.carrySharePct}% carry`,
        blurb: `Buffer for the short pool. Earns ${t.mezz.carrySharePct}% of its T-bill yield and takes losses only after short holders.`,
        leverage: null,
      };
  }
}

/** What the order ticket trades against: the paper account or the connected wallet. */
export interface TradingAccount {
  kind: "paper" | "wallet";
  cashUsd: number;
  cashLabel: string;
  held: (marketId: string, tranche: Tranche) => number;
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
