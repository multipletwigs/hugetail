export type Tranche = "long" | "short" | "senior" | "mezz";
export type Side = "buy" | "sell";

export interface PriceTick {
  /** Unix seconds. */
  time: number;
  rwaUsd: number;
  dexPriceUsd: number;
}

export type ChartRange = "1h" | "1d" | "7d" | "30d";

export interface SeriesPoint {
  /** Unix seconds, aligned to the series' bucket. */
  time: number;
  /** Oracle price. */
  value: number;
  /** CoinGecko on-chain DEX price, where the API recorded one. */
  dex?: number;
}

export interface ChartSeries {
  /** Spacing of the points; live ticks are folded into buckets of this size. */
  bucketSecs: number;
  points: SeriesPoint[];
}

export interface Candle {
  /** Unix seconds at the candle's open. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface CandleSeries {
  candleSecs: number;
  candles: Candle[];
}

export interface KeeperEvent {
  id: string;
  ts: number;
  kind: string;
  summary: string;
  txSignature?: string;
}

export interface PoolHealth {
  crPct: number | null;
  lowerCrPct: number;
  targetCrPct: number;
  upperCrPct: number;
}

export interface Market {
  id: string;
  mode: "onchain" | "paper";
  /** True when trades on this market are real swaps signed by the user's wallet. */
  walletTrading: boolean;
  symbol: string;
  name: string;
  rwaToken: string;
  price: {
    oracleUsd: number;
    dexUsd: number;
    dexImpactBps: number;
    spreadBps: number;
    dexQuoteLive: boolean;
    source: string;
    updatedTs: number;
    shockPct: number;
    annVolPct: number;
  };
  tranches: {
    long: { token: string; navUsd: number; leverage: number };
    short: {
      token: string;
      navUsd: number;
      leverage: number;
      targetLeverage: number;
    };
    senior: {
      token: string;
      navUsd: number;
      feeAprPct: number;
      carrySharePct: number;
    };
    mezz: { token: string; navUsd: number; carrySharePct: number };
  };
  longPool: PoolHealth & {
    tvlUsd: number;
    rwaSpot: number;
    rwaLent: number;
    usdcBuffer: number;
    seniorLiabilityUsd: number;
  };
  shortPool: PoolHealth & {
    vaultUsd: number;
    rwaDebt: number;
    rwaDebtUsd: number;
    mezzLiabilityUsd: number;
    earnCapacityUsd: number;
    shortCapacityUsd: number;
    shortSupply: number;
    borrowUtilizationPct: number;
  };
  caps: { maxTradeUsd: number; maxLongTvlUsd: number; maxShortDebtUsd: number };
  /** The latest price tick; the chart appends these to its history as they stream in. */
  tick: PriceTick;
  events: KeeperEvent[];
  yieldBreakdown: {
    usdyPrice: number;
    eligibleGainUsd: number;
    financedUsd: number;
    shortSharePct: number;
    lastCredit: {
      ts: number;
      seniorPerToken: number;
      leveragedPerToken: number;
    } | null;
  };
  coverMode: "atomic" | "book";
  coverMetrics: {
    id: string;
    route: "dex" | "internal" | "legacy_rebalance";
    outcome: "filled" | "retried_filled" | "race_lost" | "failed_swap";
    attempts: number;
    filledRwa: number;
    usdySpent?: number;
    confirmedAtMs: number;
    txSignature?: string;
  }[];
}

export interface Position {
  market: string;
  symbol: string;
  tranche: Tranche;
  token: string;
  shares: number;
  costUsd: number;
  valueUsd: number;
  pnlUsd: number;
  pnlPct: number;
}

export interface Account {
  startingUsd: number;
  cashUsd: number;
  equityUsd: number;
  pnlUsd: number;
  positions: Position[];
}

export interface AppState {
  usdyYield: { apyPct: number; fetchedAt: number } | null;
  markets: Market[];
  /** Set when the markets are live on a cluster; trades are then signed by the user's wallet. */
  chain: {
    cluster: string;
    faucetUsd: number;
    /** The local fork's RPC, set only on a mainnet fork, for explorer links. */
    rpcUrl?: string;
  } | null;
  /** The shared paper account, used when `chain` is null. */
  account: Account;
}

export interface WalletPosition {
  costUsd: number | null;
  market: string;
  symbol: string;
  tranche: Tranche;
  token: string;
  shares: number;
  valueUsd: number;
}

export interface WalletBalances {
  address: string;
  /** Unix milliseconds of the next allowed faucet request, or zero if unused. */
  faucetReadyAt: number;
  sol: number;
  /** Test USDC. */
  usdc: number;
  positions: WalletPosition[];
}

async function parse<T>(res: Response): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  return data;
}

/** Subscribes to the server-sent state stream; returns an unsubscribe function. */
export function subscribeState(
  onState: (state: AppState) => void,
  onStatus: (live: boolean) => void
): () => void {
  const es = new EventSource("/api/stream");
  es.onopen = () => onStatus(true);
  es.onmessage = (evt) => {
    try {
      onState(JSON.parse(evt.data) as AppState);
      onStatus(true);
    } catch {
      // Ignore a malformed frame; the next one replaces it.
    }
  };
  es.onerror = () => onStatus(false);
  return () => es.close();
}

/** Price series for a market from the start of the range up to now. */
export async function fetchHistory(
  market: string,
  range: ChartRange,
  signal?: AbortSignal
): Promise<ChartSeries> {
  const res = await fetch(
    `/api/history?market=${encodeURIComponent(market)}&range=${range}`,
    { signal }
  );
  return parse<ChartSeries>(res);
}

/** OHLC candles of the DEX price for a market, up to the live candle. */
export async function fetchCandles(
  market: string,
  range: ChartRange,
  signal?: AbortSignal
): Promise<CandleSeries> {
  const res = await fetch(
    `/api/candles?market=${encodeURIComponent(market)}&range=${range}`,
    { signal }
  );
  return parse<CandleSeries>(res);
}

/** Persistent demo override on the local test market. Zero resumes the feed. */
export async function setDemoShock(market: string, shockPct: number) {
  const response = await fetch("/api/shock", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ market, shockPct }),
  });
  return parse<AppState>(response);
}

/** A buy spends `amount` USD; a sell burns `amount` shares. */
export async function placeTrade(
  market: string,
  tranche: Tranche,
  side: Side,
  amount: number
): Promise<AppState> {
  const res = await fetch("/api/trade", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ market, tranche, side, amount }),
  });
  return parse<AppState>(res);
}

export async function resetAccount(): Promise<AppState> {
  return parse<AppState>(await fetch("/api/account/reset", { method: "POST" }));
}

const post = (path: string, body: unknown) =>
  fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

export async function fetchWallet(address: string): Promise<WalletBalances> {
  return parse<WalletBalances>(
    await fetch(`/api/wallet?address=${encodeURIComponent(address)}`)
  );
}

/** Sends the wallet test USDC, plus a little SOL for fees when it has none. */
export async function requestFaucet(wallet: string): Promise<void> {
  await parse<{ signature: string }>(await post("/api/faucet", { wallet }));
}

/** The unsigned, base64 swap transaction for the wallet to sign. */
export async function buildTrade(
  market: string,
  tranche: Tranche,
  side: Side,
  amount: number,
  wallet: string
): Promise<string> {
  const res = await post("/api/trade/build", {
    market,
    tranche,
    side,
    amount,
    wallet,
  });
  return (await parse<{ transaction: string }>(res)).transaction;
}

/** Submits the signed swap; resolves with its signature once it has confirmed. */
export async function sendTrade(transaction: string): Promise<string> {
  const res = await post("/api/trade/send", { transaction });
  return (await parse<{ signature: string }>(res)).signature;
}
