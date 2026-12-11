import { useEffect, useState } from "react";
import {
  placeTrade,
  resetAccount,
  subscribeState,
  type AppState,
  type Market,
  type PoolHealth,
  type Side,
  type Tranche,
  type WalletPosition,
} from "./api";
import { PriceChart } from "./PriceChart";
import { WalletButton } from "./WalletButton";
import { useWalletAccount } from "./useWalletAccount";

const usd = (n: number, digits = 2) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n);

const num = (n: number, digits = 2) =>
  new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n);

const signedUsd = (n: number) =>
  Math.abs(n) < 0.005 ? usd(0) : `${n > 0 ? "+" : "−"}${usd(Math.abs(n))}`;
const signedPct = (n: number) =>
  Math.abs(n) < 0.005
    ? "0.00%"
    : `${n > 0 ? "+" : "−"}${Math.abs(n).toFixed(2)}%`;
const pnlTone = (n: number) =>
  Math.abs(n) < 0.005
    ? "text-muted"
    : n > 0
      ? "text-emerald-600 dark:text-emerald-400"
      : "text-rose-600 dark:text-rose-400";

/** The price shown to users: the live DEX price, or the oracle price when there is no quote. */
const displayPrice = (m: Market) =>
  m.price.dexQuoteLive && m.price.dexUsd > 0
    ? m.price.dexUsd
    : m.price.oracleUsd;

const TRANCHES: Tranche[] = ["long", "short", "senior", "mezz"];

/** Tab label, action verbs and a one-line description for each tranche of a market. */
function trancheInfo(m: Market, tranche: Tranche) {
  const t = m.tranches;
  switch (tranche) {
    case "long":
      return {
        tab: "Long",
        token: t.long.token,
        nav: t.long.navUsd,
        buy: "Buy",
        sell: "Sell",
        blurb: `${t.long.leverage.toFixed(2)}× long ${m.symbol}. No margin calls: the pool deleverages itself.`,
      };
    case "short":
      return {
        tab: "Short",
        token: t.short.token,
        nav: t.short.navUsd,
        buy: "Buy",
        sell: "Sell",
        blurb: `${t.short.leverage.toFixed(2)}× short ${m.symbol} (target ${t.short.targetLeverage.toFixed(2)}×), with collateral earning T-bill yield.`,
      };
    case "senior":
      return {
        tab: t.senior.token,
        token: t.senior.token,
        nav: t.senior.navUsd,
        buy: "Mint",
        sell: "Redeem",
        blurb: `Dollar token backed by the long pool. Earns a ${t.senior.feeAprPct}% leverage fee plus ${t.senior.carrySharePct}% of the short pool's T-bill yield.`,
      };
    case "mezz":
      return {
        tab: t.mezz.token,
        token: t.mezz.token,
        nav: t.mezz.navUsd,
        buy: "Mint",
        sell: "Redeem",
        blurb: `Buffer for the short pool. Earns ${t.mezz.carrySharePct}% of its T-bill yield and takes losses after short holders.`,
      };
  }
}

/** What the trade panel trades against: the paper account or the connected wallet. */
interface TradingAccount {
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
  /** Shown on the button in place of trading, e.g. while no wallet is connected. */
  blocked: string | null;
  /** Link to a confirmed swap, where the cluster has a public explorer. */
  explorerUrl: (signature: string) => string | null;
}

function TradePanel({
  market,
  trading,
}: {
  market: Market;
  trading: TradingAccount;
}) {
  const [tranche, setTranche] = useState<Tranche>("long");
  const [side, setSide] = useState<Side>("buy");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(null);

  const info = trancheInfo(market, tranche);
  const held = trading.held(market.id, tranche);
  const amount = Number(input);
  const valid = input.trim() !== "" && Number.isFinite(amount) && amount > 0;
  const limit =
    side === "buy" ? Math.min(trading.cashUsd, market.caps.maxTradeUsd) : held;
  const overLimit = valid && amount > limit + 1e-9;
  const estimate = !valid
    ? null
    : side === "buy"
      ? `≈ ${num(amount / info.nav)} ${info.token}`
      : `≈ ${usd(amount * info.nav)}`;

  function clearForm() {
    setInput("");
    setError(null);
    setConfirmed(null);
  }

  async function submit() {
    setBusy(true);
    setError(null);
    setConfirmed(null);
    try {
      const signature = await trading.trade(market.id, tranche, side, amount);
      if (signature) setConfirmed(signature);
      setInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Trade failed");
    } finally {
      setBusy(false);
    }
  }

  const quick =
    side === "buy"
      ? [100, 1_000, 5_000].map((v) => ({ label: usd(v, 0), value: v }))
      : [25, 50, 100].map((pct) => ({
          label: pct === 100 ? "Max" : `${pct}%`,
          value: Math.floor(held * pct * 10_000) / 1_000_000,
        }));

  return (
    <section className="flex flex-col gap-4 rounded-2xl border border-border-low bg-card p-5">
      <div
        className="grid grid-cols-4 gap-1 rounded-lg bg-cream p-1"
        role="tablist"
      >
        {TRANCHES.map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tranche === t}
            onClick={() => {
              setTranche(t);
              clearForm();
            }}
            className={`rounded-md px-2 py-1.5 text-sm font-medium transition cursor-pointer ${
              tranche === t
                ? "bg-card shadow-sm"
                : "text-muted hover:text-foreground"
            }`}
          >
            {trancheInfo(market, t).tab}
          </button>
        ))}
      </div>

      <div>
        <p className="font-mono text-sm font-semibold">{info.token}</p>
        <p className="mt-1 text-sm text-muted">{info.blurb}</p>
      </div>

      <div className="grid grid-cols-2 gap-1 rounded-lg bg-cream p-1">
        {(["buy", "sell"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={side === s}
            onClick={() => {
              setSide(s);
              clearForm();
            }}
            className={`rounded-md py-1.5 text-sm font-medium transition cursor-pointer ${
              side === s
                ? "bg-card shadow-sm"
                : "text-muted hover:text-foreground"
            }`}
          >
            {s === "buy" ? info.buy : info.sell}
          </button>
        ))}
      </div>

      <label className="flex flex-col gap-1.5">
        <span className="text-xs text-muted">
          {side === "buy" ? "Amount (USD)" : `Amount (${info.token})`}
        </span>
        <input
          type="number"
          inputMode="decimal"
          min="0"
          step="any"
          placeholder="0.00"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          className="w-full rounded-lg border border-border-low bg-background px-3 py-2 font-mono text-lg outline-none focus:border-foreground"
        />
      </label>

      <div className="flex gap-2">
        {quick.map((q) => (
          <button
            key={q.label}
            type="button"
            disabled={q.value <= 0}
            onClick={() => setInput(String(q.value))}
            className="flex-1 rounded-md border border-border-low py-1 font-mono text-xs transition hover:bg-cream cursor-pointer disabled:cursor-default disabled:opacity-40"
          >
            {q.label}
          </button>
        ))}
      </div>

      <dl className="space-y-1.5 text-sm">
        {(
          [
            ["Price per share", usd(info.nav, 4)],
            ["You receive", estimate ?? "—"],
            ["You hold", `${num(held)} ${info.token}`],
            side === "buy"
              ? [trading.cashLabel, usd(trading.cashUsd)]
              : ["Value held", usd(held * info.nav)],
            ...(side === "buy"
              ? [["Max per trade", usd(market.caps.maxTradeUsd, 0)]]
              : []),
          ] as [string, string][]
        ).map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-muted">{label}</dt>
            <dd className="font-mono">{value}</dd>
          </div>
        ))}
      </dl>

      <button
        type="button"
        disabled={!valid || overLimit || busy || trading.blocked !== null}
        onClick={submit}
        className="rounded-lg bg-foreground py-2.5 text-sm font-semibold text-background transition hover:opacity-90 cursor-pointer disabled:cursor-default disabled:opacity-40"
      >
        {trading.blocked !== null
          ? trading.blocked
          : busy
            ? "Placing…"
            : overLimit
              ? side === "buy"
                ? "Above your balance or the trade limit"
                : "More than you hold"
              : `${side === "buy" ? info.buy : info.sell} ${info.token}`}
      </button>

      {confirmed && (
        <p role="status" className="text-sm text-muted">
          Swap confirmed.{" "}
          {trading.explorerUrl(confirmed) && (
            <a
              href={trading.explorerUrl(confirmed)!}
              target="_blank"
              rel="noreferrer"
              className="underline"
            >
              View transaction
            </a>
          )}
        </p>
      )}

      {error && (
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-400">
          {error}
        </p>
      )}
    </section>
  );
}

function PoolCard({
  title,
  pool,
  rows,
}: {
  title: string;
  pool: PoolHealth;
  rows: [string, string][];
}) {
  const scaleMax = Math.max(pool.upperCrPct + 30, 200);
  const pos = (v: number) =>
    `${((Math.min(Math.max(v, 100), scaleMax) - 100) / (scaleMax - 100)) * 100}%`;
  const inBand =
    pool.crPct === null ||
    (pool.crPct >= pool.lowerCrPct && pool.crPct <= pool.upperCrPct);

  return (
    <section className="rounded-2xl border border-border-low bg-card p-5">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="font-mono text-sm">
          <span className="font-semibold">
            {pool.crPct === null ? "No debt" : `${pool.crPct.toFixed(1)}%`}
          </span>{" "}
          <span className="text-muted">
            collateral · {inBand ? "in band" : "rebalancing"} ({pool.lowerCrPct}
            –{pool.upperCrPct}%)
          </span>
        </p>
      </div>
      <div className="relative mt-3 h-2 rounded-full bg-cream">
        <div
          className="absolute inset-y-0 rounded-full bg-emerald-500/30"
          style={{
            left: pos(pool.lowerCrPct),
            width: `calc(${pos(pool.upperCrPct)} - ${pos(pool.lowerCrPct)})`,
          }}
        />
        {pool.crPct !== null && (
          <div
            className="absolute -inset-y-0.5 w-1 -translate-x-1/2 rounded-full bg-foreground transition-all duration-300"
            style={{ left: pos(pool.crPct) }}
          />
        )}
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="flex justify-between gap-3">
            <dt className="text-muted">{label}</dt>
            <dd className="font-mono">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** Header button that sends the connected wallet test USDC. */
function FaucetButton({
  amountUsd,
  onRequest,
}: {
  amountUsd: number;
  onRequest: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="relative">
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          onRequest()
            .catch((err: unknown) =>
              setError(err instanceof Error ? err.message : "Faucet failed")
            )
            .finally(() => setBusy(false));
        }}
        className="rounded-lg border border-border-low px-3 py-1.5 text-xs font-medium transition hover:bg-cream cursor-pointer disabled:cursor-default disabled:opacity-50"
      >
        {busy ? "Sending…" : `Get ${usd(amountUsd, 0)} test USDC`}
      </button>
      {error && (
        <p
          role="alert"
          className="absolute right-0 z-10 mt-2 w-60 rounded-lg border border-border-low bg-card p-2 text-xs text-rose-600 shadow-lg dark:text-rose-400"
        >
          {error}
        </p>
      )}
    </div>
  );
}

/** The connected wallet's tranche tokens. Cost basis is not tracked on-chain, so only value shows. */
function WalletPositions({
  connected,
  positions,
  faucetUsd,
  onSelect,
}: {
  connected: boolean;
  positions: WalletPosition[] | null;
  faucetUsd: number;
  onSelect: (marketId: string) => void;
}) {
  if (!connected || !positions || positions.length === 0) {
    return (
      <p className="mt-3 text-sm text-muted">
        {!connected
          ? "Connect a wallet to see the tranche tokens it holds."
          : !positions
            ? "Loading your wallet…"
            : `No positions yet. Get ${usd(faucetUsd, 0)} of test USDC from the button above, then pick a market and trade.`}
      </p>
    );
  }
  return (
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-muted">
            <th className="pb-2 font-normal">Token</th>
            <th className="pb-2 font-normal">Market</th>
            <th className="pb-2 text-right font-normal">Shares</th>
            <th className="pb-2 text-right font-normal">Value</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {positions.map((p) => (
            <tr
              key={`${p.market}:${p.tranche}`}
              onClick={() => onSelect(p.market)}
              className="cursor-pointer border-t border-border-low hover:bg-cream"
            >
              <td className="py-2 font-semibold">{p.token}</td>
              <td className="py-2 font-sans text-muted">{p.symbol}</td>
              <td className="py-2 text-right">{num(p.shares)}</td>
              <td className="py-2 text-right">{usd(p.valueUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [live, setLive] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => subscribeState(setState, setLive), []);
  const wallet = useWalletAccount(state?.chain != null);

  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted">
        {live ? "Loading markets…" : "Connecting to the Hugetail API…"}
      </div>
    );
  }

  const { markets, account, chain } = state;
  const market = markets.find((m) => m.id === selected) ?? markets[0];
  if (!market) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-muted">
        No markets configured.
      </div>
    );
  }

  // On a live cluster trades settle from the connected wallet; otherwise from the paper account.
  const walletPositions = wallet.balances?.positions ?? [];
  const trading: TradingAccount = chain
    ? {
        cashUsd: wallet.balances?.usdc ?? 0,
        cashLabel: "Test USDC in wallet",
        held: (marketId, tranche) =>
          walletPositions.find(
            (p) => p.market === marketId && p.tranche === tranche
          )?.shares ?? 0,
        trade: wallet.swap,
        blocked: !wallet.address
          ? "Connect a wallet to trade"
          : !market.walletTrading
            ? "This market is not live on-chain"
            : null,
        explorerUrl: (signature) =>
          chain.cluster === "devnet"
            ? `https://explorer.solana.com/tx/${signature}?cluster=devnet`
            : chain.rpcUrl
              ? `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(chain.rpcUrl)}`
              : null,
      }
    : {
        cashUsd: account.cashUsd,
        cashLabel: "Cash available",
        held: (marketId, tranche) =>
          account.positions.find(
            (p) => p.market === marketId && p.tranche === tranche
          )?.shares ?? 0,
        trade: async (marketId, tranche, side, amount) => {
          setState(await placeTrade(marketId, tranche, side, amount));
        },
        blocked: null,
        explorerUrl: () => null,
      };
  const walletValueUsd =
    (wallet.balances?.usdc ?? 0) +
    walletPositions.reduce((sum, p) => sum + p.valueUsd, 0);

  return (
    <div className="min-h-screen bg-bg1 text-foreground">
      <main className="mx-auto flex max-w-6xl flex-col gap-5 px-4 py-6 sm:px-6">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight">Hugetail</h1>
            <span className="flex items-center gap-1.5 rounded-full border border-border-low px-2.5 py-0.5 text-xs text-muted">
              <span
                className={`h-2 w-2 rounded-full ${live ? "bg-emerald-500" : "bg-amber-500"}`}
              />
              {live ? "Live prices" : "Reconnecting…"} ·{" "}
              {chain ? chain.cluster : "paper trading"}
            </span>
          </div>
          <div className="flex items-center gap-5 text-sm">
            {chain ? (
              wallet.address && (
                <>
                  <div className="text-right">
                    <p className="text-xs text-muted">Wallet value</p>
                    <p className="font-mono font-semibold">
                      {wallet.balances ? usd(walletValueUsd) : "—"}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-muted">Test USDC</p>
                    <p className="font-mono font-semibold">
                      {wallet.balances ? usd(wallet.balances.usdc) : "—"}
                    </p>
                  </div>
                  <FaucetButton
                    amountUsd={chain.faucetUsd}
                    onRequest={wallet.faucet}
                  />
                </>
              )
            ) : (
              <>
                <div className="text-right">
                  <p className="text-xs text-muted">Account value</p>
                  <p className="font-mono font-semibold">
                    {usd(account.equityUsd)}{" "}
                    <span className={`font-normal ${pnlTone(account.pnlUsd)}`}>
                      {signedUsd(account.pnlUsd)}
                    </span>
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-muted">Cash</p>
                  <p className="font-mono font-semibold">
                    {usd(account.cashUsd)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (
                      window.confirm(
                        "Reset the paper account to its starting cash and drop all positions?"
                      )
                    ) {
                      void resetAccount().then(setState);
                    }
                  }}
                  className="rounded-lg border border-border-low px-3 py-1.5 text-xs font-medium transition hover:bg-cream cursor-pointer"
                >
                  Reset account
                </button>
              </>
            )}
            <WalletButton />
          </div>
        </header>

        <nav className="grid gap-3 sm:grid-cols-3" aria-label="Markets">
          {markets.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={m.id === market.id}
              onClick={() => setSelected(m.id)}
              className={`rounded-2xl border bg-card p-4 text-left transition cursor-pointer ${
                m.id === market.id
                  ? "border-foreground"
                  : "border-border-low hover:border-border-strong"
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold">{m.symbol}</span>
                <span className="font-mono text-lg font-semibold">
                  {usd(displayPrice(m))}
                </span>
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2 text-xs text-muted">
                <span>{m.name}</span>
              </div>
            </button>
          ))}
        </nav>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <section className="flex min-h-[26rem] flex-col gap-4 rounded-2xl border border-border-low bg-card p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <div>
                <h2 className="text-sm text-muted">{market.name} price</h2>
                <p className="font-mono text-3xl font-semibold">
                  {usd(displayPrice(market))}
                </p>
              </div>
              <p className="font-mono text-xs text-muted">
                {market.price.dexQuoteLive
                  ? `Jupiter DEX · trades settle at ${usd(market.price.oracleUsd)} · ${market.price.dexImpactBps} bps impact on $50k`
                  : `No live Jupiter quote · showing ${usd(market.price.oracleUsd)} from CoinGecko`}
              </p>
            </div>
            <div className="min-h-0 flex-1">
              <PriceChart
                marketId={market.id}
                symbol={market.symbol}
                tick={market.tick}
              />
            </div>
          </section>

          <TradePanel key={market.id} market={market} trading={trading} />
        </div>

        <section className="rounded-2xl border border-border-low bg-card p-5">
          <h2 className="text-sm font-semibold">Your positions</h2>
          {chain ? (
            <WalletPositions
              connected={wallet.address !== null}
              positions={wallet.balances?.positions ?? null}
              faucetUsd={chain.faucetUsd}
              onSelect={setSelected}
            />
          ) : account.positions.length === 0 ? (
            <p className="mt-3 text-sm text-muted">
              No positions yet. Pick a market and place a trade; you start with{" "}
              {usd(account.startingUsd, 0)} of paper cash.
            </p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted">
                    <th className="pb-2 font-normal">Token</th>
                    <th className="pb-2 font-normal">Market</th>
                    <th className="pb-2 text-right font-normal">Shares</th>
                    <th className="pb-2 text-right font-normal">Cost</th>
                    <th className="pb-2 text-right font-normal">Value</th>
                    <th className="pb-2 text-right font-normal">
                      Profit / loss
                    </th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {account.positions.map((p) => (
                    <tr
                      key={`${p.market}:${p.tranche}`}
                      onClick={() => setSelected(p.market)}
                      className="cursor-pointer border-t border-border-low hover:bg-cream"
                    >
                      <td className="py-2 font-semibold">{p.token}</td>
                      <td className="py-2 font-sans text-muted">{p.symbol}</td>
                      <td className="py-2 text-right">{num(p.shares)}</td>
                      <td className="py-2 text-right">{usd(p.costUsd)}</td>
                      <td className="py-2 text-right">{usd(p.valueUsd)}</td>
                      <td className={`py-2 text-right ${pnlTone(p.pnlUsd)}`}>
                        {signedUsd(p.pnlUsd)} ({signedPct(p.pnlPct)})
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <div className="grid gap-5 lg:grid-cols-2">
          <PoolCard
            title={`${market.symbol} long pool`}
            pool={market.longPool}
            rows={[
              ["Pool value", usd(market.longPool.tvlUsd, 0)],
              [
                `${market.tranches.senior.token} owed`,
                usd(market.longPool.seniorLiabilityUsd, 0),
              ],
              [`${market.rwaToken} held`, num(market.longPool.rwaSpot)],
              [
                `${market.rwaToken} lent to shorts`,
                num(market.longPool.rwaLent),
              ],
            ]}
          />
          <PoolCard
            title={`${market.symbol} short pool`}
            pool={market.shortPool}
            rows={[
              ["Collateral (USDY)", usd(market.shortPool.vaultUsd, 0)],
              [
                `${market.rwaToken} borrowed`,
                `${num(market.shortPool.rwaDebt)} (${usd(market.shortPool.rwaDebtUsd, 0)})`,
              ],
              [
                `${market.tranches.mezz.token} owed`,
                usd(market.shortPool.mezzLiabilityUsd, 0),
              ],
              [
                "Borrow limit used",
                `${market.shortPool.borrowUtilizationPct.toFixed(0)}%`,
              ],
            ]}
          />
        </div>

        <section className="rounded-2xl border border-border-low bg-card p-5">
          <h2 className="text-sm font-semibold">{market.symbol} activity</h2>
          <ul className="mt-3 divide-y divide-border-low text-sm">
            {market.events
              .filter((evt) => evt.kind !== "accrue_carry")
              .slice(0, 8)
              .map((evt) => (
                <li
                  key={evt.id}
                  className="flex items-baseline justify-between gap-4 py-2"
                >
                  <span>{evt.summary}</span>
                  <span className="shrink-0 font-mono text-xs text-muted">
                    {new Date(evt.ts).toLocaleTimeString()}
                  </span>
                </li>
              ))}
          </ul>
        </section>
      </main>
    </div>
  );
}
