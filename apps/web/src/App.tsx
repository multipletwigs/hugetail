import { useEffect, useState, type ReactNode } from "react";
import {
  placeTrade,
  resetAccount,
  subscribeState,
  type AppState,
  type Market,
  type Tranche,
} from "./api";
import {
  age,
  clock,
  num,
  price,
  signedPct,
  signedUsd,
  tone,
  usd,
} from "./format";
import { useDaySeries, useNow, useTheme } from "./hooks";
import { OrderTicket } from "./OrderTicket";
import {
  AccountPanel,
  ActivityLog,
  InstrumentsPanel,
  PositionsTable,
  RiskPanel,
} from "./panels";
import { PriceChart } from "./PriceChart";
import { displayPrice, type TradingAccount } from "./trading";
import { Sparkline, Tag, Ticking } from "./ui";
import { useWalletAccount } from "./useWalletAccount";
import { WalletButton } from "./WalletButton";

/** Change over the day: the live price against the first point of the 24h series. */
function dayChange(m: Market, series: number[] | undefined) {
  const open = series?.[0];
  if (!open) return null;
  return ((displayPrice(m) - open) / open) * 100;
}

function Logo() {
  return (
    <div className="flex items-center gap-2">
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
        <rect x="1" y="9" width="3" height="6" className="fill-up" />
        <rect x="6.5" y="5" width="3" height="10" className="fill-accent" />
        <rect x="12" y="1" width="3" height="14" className="fill-down" />
      </svg>
      <span className="text-[13px] font-bold tracking-[0.18em]">HUGETAIL</span>
    </div>
  );
}

function HeaderStat({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col justify-center gap-0.5 whitespace-nowrap">
      <span className="label">{label}</span>
      <span className="num text-xs">{children}</span>
    </div>
  );
}

function Updated({ ts }: { ts: number }) {
  const now = useNow(1000);
  const secs = now / 1000 - ts;
  return (
    <span className={secs > 60 ? "text-down" : secs > 20 ? "text-accent" : ""}>
      {age(ts, now)} ago
    </span>
  );
}

function Clock() {
  const now = useNow(1000);
  return (
    <span className="num">
      {clock(now)} <span className="text-muted">· {clock(now, true)} UTC</span>
    </span>
  );
}

/** Sends the connected wallet test USDC. */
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
    <button
      type="button"
      disabled={busy}
      title={error ?? `Send ${usd(amountUsd, 0)} of test USDC to your wallet`}
      onClick={() => {
        setBusy(true);
        setError(null);
        onRequest()
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message : "Faucet failed")
          )
          .finally(() => setBusy(false));
      }}
      className={`text-[11px] disabled:opacity-50 ${error ? "text-down" : "text-info hover:underline"}`}
    >
      {busy
        ? "Sending…"
        : error
          ? "Faucet failed · retry"
          : `+${usd(amountUsd, 0)} USDC`}
    </button>
  );
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [live, setLive] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [tranche, setTranche] = useState<Tranche>("long");
  const [tab, setTab] = useState<"positions" | "activity">("positions");
  const [showYield, setShowYield] = useState(false);
  const [theme, toggleTheme] = useTheme();

  useEffect(() => subscribeState(setState, setLive), []);
  const wallet = useWalletAccount(state?.chain != null);
  const daySeries = useDaySeries(state?.markets.map((m) => m.id) ?? []);

  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <Logo />
          <span className="label">
            {live ? "Loading markets…" : "Connecting to the Hugetail API…"}
          </span>
        </div>
      </div>
    );
  }

  const { markets, account, chain } = state;
  const market = markets.find((m) => m.id === selected) ?? markets[0];
  if (!market) {
    return (
      <div className="label flex min-h-screen items-center justify-center">
        No markets configured
      </div>
    );
  }

  // On a live cluster trades settle from the connected wallet; otherwise from the paper account.
  const walletPositions = wallet.balances?.positions ?? [];
  const explorerUrl = (signature: string) =>
    !chain
      ? null
      : chain.cluster === "devnet"
        ? `https://explorer.solana.com/tx/${signature}?cluster=devnet`
        : chain.rpcUrl
          ? `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(chain.rpcUrl)}`
          : null;
  const trading: TradingAccount = chain
    ? {
        kind: "wallet",
        cashUsd: wallet.balances?.usdc ?? 0,
        cashLabel: "Test USDC",
        held: (marketId, t) =>
          walletPositions.find((p) => p.market === marketId && p.tranche === t)
            ?.shares ?? 0,
        trade: wallet.swap,
        blockedFor: (marketId) =>
          !wallet.address
            ? "Connect a wallet to trade"
            : !markets.find((m) => m.id === marketId)?.walletTrading
              ? "Market not live on-chain"
              : null,
        explorerUrl,
      }
    : {
        kind: "paper",
        cashUsd: account.cashUsd,
        cashLabel: "Cash",
        held: (marketId, t) =>
          account.positions.find(
            (p) => p.market === marketId && p.tranche === t
          )?.shares ?? 0,
        trade: async (marketId, t, side, amount) => {
          setState(await placeTrade(marketId, t, side, amount));
        },
        blockedFor: () => null,
        explorerUrl: () => null,
      };
  const walletValueUsd =
    (wallet.balances?.usdc ?? 0) +
    walletPositions.reduce((sum, p) => sum + p.valueUsd, 0);
  const positionCount = chain
    ? walletPositions.length
    : account.positions.length;

  const onReset = () => {
    if (
      window.confirm(
        "Reset the paper account to its starting cash and drop all positions?"
      )
    ) {
      void resetAccount().then(setState);
    }
  };

  const series = daySeries[market.id];
  const change = dayChange(market, series);
  const last = displayPrice(market);
  const hi = series?.length ? Math.max(...series, last) : null;
  const lo = series?.length ? Math.min(...series, last) : null;
  const p = market.price;

  return (
    <div className="flex min-h-screen flex-col bg-bg lg:h-screen lg:overflow-hidden">
      {/* Top bar */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-4 border-b bg-panel px-3">
        <div className="flex items-center gap-3">
          <Logo />
          <span className="hidden text-[11px] text-muted sm:inline">
            RWA mirror markets
          </span>
          <Tag
            className={
              chain
                ? "border-info/50 text-info"
                : "border-accent/50 text-accent"
            }
          >
            {chain ? chain.cluster : "Paper"}
          </Tag>
        </div>
        <div className="flex items-center gap-5">
          <div className="num hidden items-center gap-5 text-xs md:flex">
            {chain ? (
              wallet.address &&
              wallet.balances && (
                <>
                  <span>
                    <span className="text-muted">Value </span>
                    {usd(walletValueUsd)}
                  </span>
                  <span>
                    <span className="text-muted">USDC </span>
                    {usd(wallet.balances.usdc)}
                  </span>
                </>
              )
            ) : (
              <>
                <span>
                  <span className="text-muted">Equity </span>
                  {usd(account.equityUsd)}
                </span>
                <span>
                  <span className="text-muted">PnL </span>
                  <span className={tone(account.pnlUsd)}>
                    {signedUsd(account.pnlUsd)}
                  </span>
                </span>
                <span>
                  <span className="text-muted">Cash </span>
                  {usd(account.cashUsd)}
                </span>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            className="flex h-7 w-7 items-center justify-center border border-line-strong text-dim transition-colors hover:bg-hover hover:text-fg"
          >
            {theme === "dark" ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden
              >
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
              </svg>
            ) : (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden
              >
                <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
              </svg>
            )}
          </button>
          <WalletButton />
        </div>
      </header>

      {/* Market strip */}
      <nav
        aria-label="Markets"
        className="flex h-12 shrink-0 overflow-x-auto border-b bg-bg"
      >
        {markets.map((m) => {
          const s = daySeries[m.id];
          const ch = dayChange(m, s);
          const active = m.id === market.id;
          return (
            <button
              key={m.id}
              type="button"
              aria-pressed={active}
              onClick={() => setSelected(m.id)}
              className={`flex shrink-0 items-center gap-3 border-r border-b-2 px-4 text-left transition-colors ${
                active
                  ? "border-b-accent bg-panel"
                  : "border-b-transparent hover:bg-panel/60"
              }`}
            >
              <span className="flex flex-col">
                <span className="text-[13px] font-semibold">{m.symbol}</span>
                <span className="text-[10.5px] text-muted">{m.name}</span>
              </span>
              <span className="flex flex-col items-end">
                <Ticking value={displayPrice(m)} className="text-[13px]">
                  {price(displayPrice(m))}
                </Ticking>
                <span
                  className={`num text-[10.5px] ${ch === null ? "text-muted" : tone(ch)}`}
                >
                  {ch === null ? "—" : signedPct(ch)}
                </span>
              </span>
              <Sparkline
                points={s ? [...s, displayPrice(m)] : []}
                up={(ch ?? 0) >= 0}
              />
            </button>
          );
        })}
      </nav>

      {/* Workspace */}
      <main className="grid flex-1 grid-cols-1 gap-px bg-line lg:min-h-0 lg:grid-cols-[16.5rem_minmax(0,1fr)_20rem]">
        {/* Left: instruments and pool risk */}
        <div className="order-3 flex flex-col gap-px lg:order-none lg:min-h-0">
          <InstrumentsPanel
            key={`instruments:${market.id}`}
            market={market}
            tranche={tranche}
            onSelect={setTranche}
            held={(t) => trading.held(market.id, t)}
          />
          <RiskPanel key={`risk:${market.id}`} market={market} />
        </div>

        {/* Centre: market header, chart, positions and activity */}
        <div className="order-1 flex flex-col gap-px lg:order-none lg:min-h-0 lg:overflow-y-auto">
          <section className="flex shrink-0 flex-wrap items-center gap-x-6 gap-y-2 bg-panel px-3 py-2">
            <div className="flex items-center gap-3">
              <div className="flex flex-col">
                <span className="flex items-center gap-2">
                  <span className="text-sm font-semibold">
                    {market.symbol}
                    <span className="text-muted"> / USD</span>
                  </span>
                  {p.shockPct !== 0 && (
                    <Tag className="border-accent/50 text-accent">
                      Shock {signedPct(p.shockPct, 0)}
                    </Tag>
                  )}
                </span>
                <span className="text-[11px] text-muted">{market.name}</span>
              </div>
              <Ticking
                key={market.id}
                value={last}
                className="text-2xl font-semibold"
              >
                {price(last)}
              </Ticking>
              {change !== null && (
                <span className={`num text-xs ${tone(change)}`}>
                  {signedPct(change)}
                  <span className="ml-1 text-muted">24h</span>
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              <HeaderStat label="Oracle">{price(p.oracleUsd)}</HeaderStat>
              <HeaderStat label="DEX">
                {p.dexQuoteLive ? (
                  price(p.dexUsd)
                ) : (
                  <span className="text-muted">no quote</span>
                )}
              </HeaderStat>
              <HeaderStat label="Spread">{num(p.spreadBps, 0)} bps</HeaderStat>
              <HeaderStat label="Impact $50K">
                {num(p.dexImpactBps, 0)} bps
              </HeaderStat>
              <HeaderStat label="24h H / L">
                {hi === null || lo === null
                  ? "—"
                  : `${price(hi)} / ${price(lo)}`}
              </HeaderStat>
              <HeaderStat label="Vol 30d">{num(p.annVolPct, 1)}%</HeaderStat>
              <HeaderStat label="Updated">
                <Updated ts={p.updatedTs} />
              </HeaderStat>
            </div>
          </section>

          <section className="h-[26rem] shrink-0 bg-panel lg:h-auto lg:min-h-[14rem] lg:flex-1 lg:shrink">
            <PriceChart marketId={market.id} tick={market.tick} theme={theme} />
          </section>

          <section className="flex h-[15rem] shrink-0 flex-col bg-panel lg:h-auto lg:min-h-[8rem] lg:shrink lg:basis-[14rem] lg:grow-0">
            <div className="flex h-8 shrink-0 items-center justify-between border-b pr-3">
              <div className="flex h-full" role="tablist" aria-label="Blotter">
                {(
                  [
                    ["positions", `Positions (${positionCount})`],
                    ["activity", `${market.symbol} keeper log`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={`label h-full border-r border-b-2 px-3 transition-colors ${
                      tab === id
                        ? "border-b-accent text-fg"
                        : "border-b-transparent hover:text-dim"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {tab === "activity" && (
                <label className="flex items-center gap-1.5 text-[11px] text-muted">
                  <input
                    type="checkbox"
                    checked={showYield}
                    onChange={(e) => setShowYield(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  Show yield accruals
                </label>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {tab === "positions" ? (
                <PositionsTable
                  account={account}
                  wallet={wallet.balances}
                  mode={chain ? "wallet" : "paper"}
                  trading={trading}
                  onSelect={(marketId, t) => {
                    setSelected(marketId);
                    setTranche(t);
                  }}
                  empty={
                    chain
                      ? !wallet.address
                        ? "Connect a wallet to see its positions."
                        : !wallet.balances
                          ? "Loading your wallet…"
                          : "No positions. Get test USDC from the wallet panel, then place an order."
                      : `No open positions. You start with ${usd(account.startingUsd, 0)} of paper cash.`
                  }
                />
              ) : (
                <ActivityLog
                  events={market.events}
                  showYield={showYield}
                  explorerUrl={explorerUrl}
                />
              )}
            </div>
          </section>
        </div>

        {/* Right: order ticket and account */}
        <div className="order-2 flex flex-col gap-px lg:order-none lg:min-h-0 lg:overflow-y-auto">
          <OrderTicket
            key={market.id}
            market={market}
            tranche={tranche}
            onTranche={setTranche}
            trading={trading}
          />
          <AccountPanel
            mode={chain ? "wallet" : "paper"}
            account={account}
            wallet={wallet.balances}
            walletConnected={wallet.address !== null}
            walletValueUsd={walletValueUsd}
            onReset={onReset}
            faucet={
              chain && wallet.address ? (
                <FaucetButton
                  amountUsd={chain.faucetUsd}
                  onRequest={wallet.faucet}
                />
              ) : undefined
            }
          />
          <div className="flex-1 bg-panel" />
        </div>
      </main>

      {/* Status bar */}
      <footer className="flex h-6 shrink-0 items-center justify-between gap-4 border-t bg-panel px-3 text-[11px] text-dim">
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 rounded-full ${live ? "pulse-dot bg-up" : "bg-accent"}`}
            />
            {live ? "Live" : "Reconnecting…"}
          </span>
          <span className="text-muted">
            {chain ? `Cluster ${chain.cluster}` : "Paper trading · no chain"}
          </span>
          <span className="hidden text-muted sm:inline">Feed {p.source}</span>
        </div>
        <Clock />
      </footer>
    </div>
  );
}
