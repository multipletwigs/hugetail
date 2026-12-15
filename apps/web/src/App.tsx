import { useEffect, useRef, useState, type ReactNode } from "react";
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
import { YieldBreakdown } from "./YieldBreakdown";
import { OrderTicket } from "./OrderTicket";
import {
  AccountPanel,
  ActivityLog,
  InstrumentsPanel,
  PositionsTable,
  RiskPanel,
} from "./panels";
import { PriceChart } from "./PriceChart";
import { displayPrice, trancheInfo, type TradingAccount } from "./trading";
import { Logo, Sparkline, Tag, Ticking } from "./ui";
import { useWalletAccount } from "./useWalletAccount";
import { WalletButton } from "./WalletButton";
import { DemoStart, FaucetButton } from "./WalletFunding";

/** Change over the day: the live price against the first point of the 24h series. */
function dayChange(m: Market, series: number[] | undefined) {
  const open = series?.[0];
  if (!open) return null;
  return ((displayPrice(m) - open) / open) * 100;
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

function tabFromHash() {
  if (window.location.hash === "#yield") return "yield";
  if (window.location.hash === "#keeper") return "activity";
  return "positions";
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [live, setLive] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const activeMarket = useRef<HTMLButtonElement>(null);
  const [tranche, setTranche] = useState<Tranche>("long");
  const [tab, setTab] = useState<"positions" | "activity" | "yield">(
    tabFromHash
  );
  const [scenario, setScenario] = useState<number | null>(null);
  const [showYield, setShowYield] = useState(false);
  const [theme, toggleTheme] = useTheme();

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    // Selecting a market from the picker or the positions table can put it off screen.
    if (selected)
      activeMarket.current?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
  }, [selected]);
  useEffect(() => subscribeState(setState, setLive), []);
  const wallet = useWalletAccount(state?.chain ?? null);
  const daySeries = useDaySeries(state?.markets.map((m) => m.id) ?? []);

  if (!state) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <Logo />
          <span className="label">
            {import.meta.env.VITE_SURFPOOL === "1"
              ? "Starting Surfpool · the first visit can take a minute…"
              : live ? "Loading markets…" : "Connecting to the Hugetail API…"}
          </span>
        </div>
      </div>
    );
  }

  const { markets, account, chain } = state;
  const usdyRate = scenario ?? state.usdyYield?.apyPct ?? null;
  const market = markets.find((m) => m.id === selected) ?? markets[0];
  if (!market) {
    return (
      <div className="label flex min-h-screen items-center justify-center">
        No markets configured
      </div>
    );
  }

  // On a live cluster trades settle from the connected wallet; otherwise from the paper account.
  // Refresh marks with the price stream, independently of the slower wallet poll.
  const walletPositions = (wallet.balances?.positions ?? []).map((p) => {
    const current = markets.find((m) => m.id === p.market);
    return current
      ? { ...p, valueUsd: p.shares * trancheInfo(current, p.tranche).nav }
      : p;
  });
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
        position: (marketId, t) =>
          walletPositions.find((p) => p.market === marketId && p.tranche === t),
        trade: wallet.swap,
        blockedFor: (marketId) =>
          !wallet.address
            ? "Connect a wallet to trade"
            : !wallet.balances
              ? "Checking wallet…"
              : !markets.find((m) => m.id === marketId)?.walletTrading
                ? "Market not live on-chain"
                : null,
        explorerUrl,
      }
    : {
        kind: "paper",
        cashUsd: account.cashUsd,
        cashLabel: "Cash",
        position: (marketId, t) =>
          account.positions.find(
            (p) => p.market === marketId && p.tranche === t
          ),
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
            {chain?.cluster === "surfpool" ? "Shared demo · balances reset on restart" : "RWA mirror markets"}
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
          {chain?.cluster === "surfpool" && (
            <a href="https://hugetail.vercel.app/app" className="text-xs text-info hover:underline">Devnet ↗</a>
          )}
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
          {chain && (
            <WalletButton
              account={wallet}
              cluster={chain.cluster}
              faucetUsd={chain.faucetUsd}
            />
          )}
        </div>
      </header>

      <main className="grid min-w-0 flex-1 grid-cols-1 gap-px bg-line lg:min-h-0 lg:grid-cols-[16.5rem_minmax(0,1fr)_20rem] lg:grid-rows-[auto_minmax(0,1fr)]">
        <nav
          aria-label="Markets"
          className="flex h-12 min-w-0 bg-bg lg:h-auto lg:max-h-[42vh] lg:flex-col lg:bg-panel"
        >
          <label className="relative flex shrink-0 items-center gap-2 border-r bg-panel px-3 text-xs font-medium hover:bg-hover focus-within:ring-2 focus-within:ring-inset focus-within:ring-info lg:h-8 lg:border-r-0 lg:border-b">
            <span className="label text-dim">Markets</span>
            <span className="num text-[11px] text-muted">{markets.length}</span>
            <svg
              aria-hidden
              width="10"
              height="6"
              viewBox="0 0 10 6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
            >
              <path d="m1 1 4 4 4-4" />
            </svg>
            <span className="label ml-auto hidden lg:inline">Price</span>
            <span className="label hidden w-14 text-right lg:inline">24h</span>
            <select
              aria-label="Choose market"
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              value={market.id}
              onChange={(event) => setSelected(event.target.value)}
            >
              {markets.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.symbol} · {m.name}
                </option>
              ))}
            </select>
          </label>
          <div className="flex min-h-0 min-w-0 flex-auto overflow-x-auto lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto">
            {markets.map((m) => {
              const s = daySeries[m.id];
              const ch = dayChange(m, s);
              const active = m.id === market.id;
              return (
                <button
                  key={m.id}
                  ref={active ? activeMarket : undefined}
                  type="button"
                  aria-pressed={active}
                  title={m.name}
                  onClick={() => setSelected(m.id)}
                  className={`flex shrink-0 items-center gap-3 border-r border-b-2 px-4 text-left transition-colors lg:grid lg:h-8 lg:grid-cols-[minmax(0,1fr)_2.75rem_3.75rem_3.5rem] lg:gap-1.5 lg:border-r-0 lg:border-b-0 lg:border-l-2 lg:px-3 ${
                    active
                      ? "border-b-accent bg-panel lg:border-l-accent lg:bg-raised"
                      : "border-b-transparent hover:bg-panel/60 lg:border-l-transparent lg:hover:bg-hover"
                  }`}
                >
                  <span className="flex flex-col">
                    <span className="text-[13px] font-semibold lg:text-xs">
                      {m.symbol}
                    </span>
                    <span className="text-[10.5px] text-muted lg:sr-only">
                      {m.name}
                    </span>
                  </span>
                  <span className="flex flex-col items-end lg:contents">
                    <Ticking
                      value={displayPrice(m)}
                      className="text-[13px] lg:justify-self-end lg:text-xs"
                    >
                      {price(displayPrice(m))}
                    </Ticking>
                    <span
                      className={`num text-[10.5px] lg:text-right lg:text-[11px] ${ch === null ? "text-muted" : tone(ch)}`}
                    >
                      {ch === null ? "—" : signedPct(ch)}
                    </span>
                  </span>
                  <span className="lg:col-start-2 lg:row-start-1">
                    <Sparkline
                      width={44}
                      height={18}
                      points={s ? [...s, displayPrice(m)] : []}
                      up={(ch ?? 0) >= 0}
                    />
                  </span>
                </button>
              );
            })}
          </div>
        </nav>

        {/* Left: instruments and pool risk */}
        <div className="order-3 flex flex-col gap-px lg:order-none lg:col-start-1 lg:row-start-2 lg:min-h-0 lg:overflow-y-auto">
          <InstrumentsPanel
            key={`instruments:${market.id}`}
            market={market}
            tranche={tranche}
            onSelect={setTranche}
            held={(t) => trading.position(market.id, t)?.shares ?? 0}
          />
          <RiskPanel key={`risk:${market.id}`} market={market} />
        </div>

        {/* Centre: market header, chart, positions and activity */}
        <div className="order-1 flex min-w-0 flex-col gap-px lg:order-none lg:row-span-2 lg:min-h-0 lg:overflow-y-auto">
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
              <HeaderStat label="Impact $50K (est.)">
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

          <section
            id="yield"
            className="flex h-[15rem] shrink-0 flex-col bg-panel lg:h-auto lg:min-h-[8rem] lg:shrink lg:basis-[14rem] lg:grow-0"
          >
            <div className="flex min-h-8 shrink-0 flex-wrap items-center justify-between border-b">
              <div className="flex h-8" role="tablist" aria-label="Blotter">
                {(
                  [
                    ["positions", `Positions (${positionCount})`],
                    ["yield", "Yield"],
                    ["activity", "Keeper log"],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => {
                      setTab(id);
                      window.history.replaceState(
                        null,
                        "",
                        id === "activity" ? "#keeper" : "#" + id
                      );
                    }}
                    className={`label h-full border-r border-b-2 px-2 sm:px-3 transition-colors ${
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
                <label className="flex items-center gap-1.5 px-3 py-1 text-[11px] text-muted">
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
                  rows={chain ? walletPositions : account.positions}
                  trading={trading}
                  onSelect={(marketId, t) => {
                    setSelected(marketId);
                    setTranche(t);
                  }}
                  empty={
                    chain
                      ? !wallet.address
                        ? wallet.startDemo
                          ? chain?.cluster === "surfpool" ? "Use the demo wallet to get started." : "Use the demo wallet or connect a browser wallet to get started."
                          : "Connect a wallet to see its positions."
                        : !wallet.balances
                          ? "Loading your wallet…"
                          : wallet.balances.usdc > 0
                            ? "Place your first order to see your positions here."
                            : "Get test USDC to place your first order."
                      : `No open positions. You start with ${usd(account.startingUsd, 0)} of paper cash.`
                  }
                />
              ) : tab === "yield" ? (
                <YieldBreakdown
                  market={market}
                  rate={usdyRate}
                  onRate={setScenario}
                  scenario={scenario !== null}
                  quote={state.usdyYield}
                />
              ) : (
                <ActivityLog
                  key={market.id}
                  market={market}
                  showYield={showYield}
                  explorerUrl={explorerUrl}
                />
              )}
            </div>
          </section>
        </div>

        {/* Right: order ticket and account */}
        <div className="order-2 flex min-w-0 flex-col gap-px lg:order-none lg:row-span-2 lg:min-h-0 lg:overflow-y-auto">
          <OrderTicket
            key={market.id + ":" + (wallet.address ?? "")}
            setup={
              chain && wallet.startDemo ? (
                <DemoStart wallet={wallet} amount={chain.faucetUsd} />
              ) : null
            }
            funding={
              chain && wallet.balances ? (
                <FaucetButton
                  primary
                  wallet={wallet}
                  amount={chain.faucetUsd}
                />
              ) : null
            }
            usdyRate={usdyRate}
            scenario={scenario !== null}
            sol={wallet.balances?.sol}
            market={market}
            tranche={tranche}
            onTranche={setTranche}
            trading={trading}
          />
          {wallet.address && wallet.loadFailed && (
            <p role="alert" className="bg-panel px-3 py-2 text-xs text-down">
              Couldn’t update balances.{" "}
              <button
                type="button"
                className="underline"
                onClick={wallet.refresh}
              >
                Retry
              </button>
            </p>
          )}
          {wallet.address && wallet.error && (
            <p role="alert" className="bg-panel px-3 py-2 text-xs text-down">
              {wallet.error}
            </p>
          )}
          {(!chain || !wallet.startDemo) && (
            <AccountPanel
              demo={wallet.demo}
              mode={chain ? "wallet" : "paper"}
              account={account}
              wallet={wallet.balances}
              walletConnected={wallet.address !== null}
              walletValueUsd={walletValueUsd}
              onReset={onReset}
              faucet={
                chain && wallet.address ? (
                  <FaucetButton amount={chain.faucetUsd} wallet={wallet} />
                ) : undefined
              }
            />
          )}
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
          <span className="hidden text-muted sm:inline">
            Data by CoinGecko{p.source === "coingecko-pro" ? " Pro" : ""}
          </span>
        </div>
        <Clock />
      </footer>
    </div>
  );
}
