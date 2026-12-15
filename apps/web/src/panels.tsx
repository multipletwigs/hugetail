import { setDemoShock } from "./api";
import { useState, type ReactNode } from "react";
import type {
  Account,
  Market,
  Tranche,
  WalletBalances,
  WalletPosition,
} from "./api";
import {
  clock,
  num,
  signedPct,
  signedUsd,
  tone,
  usd,
  usdCompact,
} from "./format";
import {
  TRANCHES,
  earnRoom,
  positionStats,
  sellable,
  trancheInfo,
  type TradingAccount,
} from "./trading";
import { BandGauge, Meter, Panel, Row, Tag, Ticking } from "./ui";

/** The selected market's four tranches; picking one loads it into the order ticket. */
export function InstrumentsPanel({
  market,
  tranche,
  onSelect,
  held,
}: {
  market: Market;
  tranche: Tranche;
  onSelect: (t: Tranche) => void;
  held: (tranche: Tranche) => number;
}) {
  return (
    <Panel
      title="Instruments"
      className="shrink-0"
      right={<span className="num text-[11px] text-dim">{market.symbol}</span>}
    >
      <div className="num flex px-3 pt-2 pb-1 text-[10px] tracking-wider text-muted uppercase">
        <span className="flex-1">Token</span>
        <span>NAV</span>
      </div>
      <ul>
        {TRANCHES.map((t) => {
          const info = trancheInfo(market, t);
          const active = t === tranche;
          const pos = held(t);
          return (
            <li key={t}>
              <button
                type="button"
                aria-pressed={active}
                onClick={() => onSelect(t)}
                className={`flex w-full items-center gap-2 border-l-2 px-3 py-1.5 text-left transition-colors ${
                  active
                    ? "border-accent bg-raised"
                    : "border-transparent hover:bg-hover"
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="num text-[13px] font-semibold">
                      {info.token}
                    </span>
                    {pos > 0 && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-info"
                        title="You hold this"
                      />
                    )}
                  </span>
                  <span className="block text-[11px] text-muted">
                    <span
                      className={
                        t === "long"
                          ? "text-up"
                          : t === "short"
                            ? "text-down"
                            : "text-dim"
                      }
                    >
                      {info.kind}
                    </span>{" "}
                    · {info.terms}
                  </span>
                </span>
                <Ticking value={info.nav} className="text-[13px]">
                  {num(info.nav, 4)}
                </Ticking>
              </button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

function crState(cr: number | null, lower: number, upper: number) {
  if (cr === null) return <Tag>No debt</Tag>;
  if (cr < lower)
    return <Tag className="border-down/50 text-down">Below band</Tag>;
  if (cr > upper)
    return <Tag className="border-accent/50 text-accent">Above band</Tag>;
  return <Tag className="border-up/40 text-up">In band</Tag>;
}

function PoolBlock({
  title,
  cr,
  lower,
  target,
  upper,
  children,
}: {
  title: string;
  cr: number | null;
  lower: number;
  target: number;
  upper: number;
  children: ReactNode;
}) {
  return (
    <div className="border-b px-3 py-2.5 last:border-b-0">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="label">{title}</span>
        {crState(cr, lower, upper)}
      </div>
      <div className="mb-1 flex items-baseline justify-between">
        <span className="text-[11px] text-dim">Collateral ratio</span>
        <Ticking
          value={cr ?? 0}
          colour={false}
          className="text-lg font-semibold"
        >
          {cr === null ? "—" : `${num(cr, 2)}%`}
        </Ticking>
      </div>
      <BandGauge value={cr} lower={lower} target={target} upper={upper} />
      <dl className="mt-2 text-xs">{children}</dl>
    </div>
  );
}

/** Both pools' collateral against their rebalancing bands, plus balances and caps. */
export function RiskPanel({ market }: { market: Market }) {
  const { longPool: lp, shortPool: sp, caps } = market;
  const tvlUsedPct =
    caps.maxLongTvlUsd > 0 ? (lp.tvlUsd / caps.maxLongTvlUsd) * 100 : 0;
  const debtUsedPct =
    caps.maxShortDebtUsd > 0 ? (sp.rwaDebtUsd / caps.maxShortDebtUsd) * 100 : 0;
  return (
    <Panel
      title="Pool risk"
      className="lg:flex-1"
      bodyClassName="overflow-y-auto"
    >
      <PoolBlock
        title="Long pool"
        cr={lp.crPct}
        lower={lp.lowerCrPct}
        target={lp.targetCrPct}
        upper={lp.upperCrPct}
      >
        <Row label="TVL">{usdCompact(lp.tvlUsd)}</Row>
        <Row label={`${market.tranches.senior.token} owed`}>
          {usdCompact(lp.seniorLiabilityUsd)}
        </Row>
        <Row label={`${market.rwaToken} held / lent`}>
          {num(lp.rwaSpot)} / {num(lp.rwaLent)}
        </Row>
        <Row label="USDC buffer">{usd(lp.usdcBuffer)}</Row>
        <Row label="TVL cap">
          {num(tvlUsedPct, 1)}% of {usdCompact(caps.maxLongTvlUsd)}
        </Row>
        <Meter pct={tvlUsedPct} />
      </PoolBlock>
      <PoolBlock
        title="Short pool"
        cr={sp.crPct}
        lower={sp.lowerCrPct}
        target={sp.targetCrPct}
        upper={sp.upperCrPct}
      >
        <Row label="Collateral (USDY)">{usdCompact(sp.vaultUsd)}</Row>
        <Row label={`${market.rwaToken} borrowed`}>
          {num(sp.rwaDebt)}{" "}
          <span className="text-muted">({usdCompact(sp.rwaDebtUsd)})</span>
        </Row>
        <Row label={`${market.tranches.mezz.token} owed`}>
          {usdCompact(sp.mezzLiabilityUsd)}
        </Row>
        <Row label="Earn capacity left">{usd(earnRoom(market))}</Row>
        <Row label="Borrow limit used">{num(sp.borrowUtilizationPct, 0)}%</Row>
        <Meter pct={sp.borrowUtilizationPct} />
        <Row label="Debt cap" className="mt-1">
          {num(debtUsedPct, 1)}% of {usdCompact(caps.maxShortDebtUsd)}
        </Row>
      </PoolBlock>
    </Panel>
  );
}

/** Closes a whole position with one click, against the paper account or the wallet. */
function CloseButton({
  position,
  trading,
}: {
  position: { market: string; tranche: Tranche; shares: number };
  trading: TradingAccount;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shares = sellable(position.shares);
  const blocked = trading.blockedFor(position.market);
  return (
    <button
      type="button"
      disabled={busy || shares <= 0 || blocked !== null}
      title={error ?? blocked ?? "Sell the whole position"}
      onClick={(e) => {
        e.stopPropagation();
        setBusy(true);
        setError(null);
        trading
          .trade(position.market, position.tranche, "sell", shares)
          .catch((err: unknown) =>
            setError(err instanceof Error ? err.message : "Close failed")
          )
          .finally(() => setBusy(false));
      }}
      className={`h-5 border px-1.5 text-[10px] font-semibold tracking-wider uppercase transition-colors disabled:opacity-40 ${
        error
          ? "border-down/60 text-down"
          : "border-line-strong text-dim hover:border-down/60 hover:text-down"
      }`}
    >
      {busy ? "…" : error ? "Retry" : "Close"}
    </button>
  );
}

const th = "px-3 py-1.5 font-normal";

/** Open positions across every market; a row selects its market and tranche. */
export function PositionsTable({
  rows,
  trading,
  onSelect,
  empty,
}: {
  rows: WalletPosition[];
  trading: TradingAccount;
  onSelect: (marketId: string, tranche: Tranche) => void;
  empty: ReactNode;
}) {
  if (rows.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-muted">
        {empty}
      </div>
    );
  }

  return (
    <table className="w-full min-w-[40rem] text-xs whitespace-nowrap">
      <thead className="sticky top-0 bg-panel">
        <tr className="label border-b text-right">
          <th className={`${th} text-left`}>Instrument</th>
          <th className={`${th} text-left`}>Market</th>
          <th className={th}>Size</th>
          <th className={th}>Entry NAV</th>
          <th className={th}>Mark</th>
          <th className={th}>Value</th>
          <th className={th}>Unrealized P&amp;L</th>
          <th className={`${th} w-16`} />
        </tr>
      </thead>
      <tbody className="num">
        {rows.map((p) => {
          const stats = positionStats(p);
          return (
            <tr
              key={`${p.market}:${p.tranche}`}
              onClick={() => onSelect(p.market, p.tranche)}
              className="cursor-pointer border-b border-line/60 text-right hover:bg-hover"
            >
              <td className="text-left font-semibold">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect(p.market, p.tranche);
                  }}
                  title="Load into the order ticket"
                  className="w-full px-3 py-1.5 text-left hover:text-accent"
                >
                  <span
                    className={`mr-2 inline-block h-2 w-0.5 align-middle ${
                      p.tranche === "long"
                        ? "bg-up"
                        : p.tranche === "short"
                          ? "bg-down"
                          : "bg-dim"
                    }`}
                  />
                  {p.token}
                </button>
              </td>
              <td className="px-3 py-1.5 text-left font-sans text-dim">
                {p.symbol}
              </td>
              <td className="px-3 py-1.5">{num(p.shares, 4)}</td>
              <td className="px-3 py-1.5 text-dim">
                {stats ? num(stats.entry, 6) : "—"}
              </td>
              <td className="px-3 py-1.5">
                {p.shares > 0 ? num(p.valueUsd / p.shares, 6) : "—"}
              </td>
              <td className="px-3 py-1.5">{usd(p.valueUsd)}</td>
              <td className={`px-3 py-1.5 ${tone(stats?.pnl ?? 0)}`}>
                {stats ? (
                  <>
                    {signedUsd(stats.pnl)}{" "}
                    <span className="opacity-75">({signedPct(stats.pct)})</span>
                  </>
                ) : (
                  "—"
                )}
              </td>
              <td className="px-3 py-1.5">
                <CloseButton position={p} trading={trading} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const EVENT_TAGS: Record<string, { label: string; className: string }> = {
  publish_price: { label: "Price", className: "text-info border-info/40" },
  rebalance_long: { label: "Rebal L", className: "text-up border-up/40" },
  cover_failed: { label: "Cover", className: "text-down border-down/40" },
  internal_settle: { label: "USDC", className: "text-accent border-accent/40" },
  rebalance_short: { label: "Rebal S", className: "text-down border-down/40" },
  accrue_carry: { label: "Yield", className: "text-dim border-line-strong" },
  trade: { label: "Trade", className: "text-accent border-accent/40" },
};

/** The keeper's log for the selected market, newest first. */
export function ActivityLog({
  market,
  showYield,
  explorerUrl,
}: {
  market: Market;
  showYield: boolean;
  explorerUrl: (signature: string) => string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const last = market.coverMetrics?.[0];
  const shocked = market.price.shockPct !== 0;
  async function toggleShock() {
    setBusy(true);
    setError("");
    try {
      await setDemoShock(market.id, shocked ? 0 : 20);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not change demo price"
      );
    } finally {
      setBusy(false);
    }
  }
  const shown = market.events.filter(
    (e) => showYield || e.kind !== "accrue_carry"
  );
  return (
    <>
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b bg-raised px-3 py-2 text-xs"
        role="status"
      >
        <span className="font-medium">
          {market.coverMode === "atomic"
            ? "Flash cover · Surfpool test maker"
            : "Book rebalancing"}
        </span>
        <span className="text-dim">
          {!last
            ? "No covers this session"
            : last.outcome === "failed_swap"
              ? "Last cover unconfirmed"
              : last.outcome === "race_lost"
                ? "Already balanced"
                : `${clock(last.confirmedAtMs)} · ${num(last.filledRwa, 6)} ${market.rwaToken} debt retired${last.usdySpent != null ? " · " + num(last.usdySpent, 6) + " USDY spent" : ""}`}
        </span>
        {market.coverMode === "atomic" && (
          <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1">
            <button
              type="button"
              disabled={busy}
              onClick={toggleShock}
              className="rounded-sm border border-line-strong bg-panel px-2 py-1 font-medium hover:bg-hover disabled:opacity-60"
            >
              {busy
                ? "Updating…"
                : shocked
                  ? "Clear price shock"
                  : "Simulate +20%"}
            </button>
            <span className="text-[11px] text-dim">
              Changes {market.symbol} for everyone on this fork. Clearing keeps trades.
              {import.meta.env.VITE_SURFPOOL === "1" && " Clears automatically after 45 seconds."}
            </span>
          </div>
        )}
        {error && (
          <span role="alert" className="text-down">
            {error}
          </span>
        )}
      </div>
      <ul className="num text-xs">
        {shown.map((evt) => {
          const tag = EVENT_TAGS[evt.kind] ?? {
            label: evt.kind.replace(/_/g, " "),
            className: "text-dim border-line-strong",
          };
          const href = evt.txSignature ? explorerUrl(evt.txSignature) : null;
          return (
            <li
              key={evt.id}
              className="flex items-baseline gap-3 border-b border-line/60 px-3 py-1.5 hover:bg-hover"
            >
              <span className="shrink-0 text-muted">{clock(evt.ts)}</span>
              <span className="w-16 shrink-0">
                <Tag className={tag.className}>{tag.label}</Tag>
              </span>
              <span className="min-w-0 flex-1 font-sans text-dim">
                {evt.summary}
              </span>
              {href && (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 text-info hover:underline"
                >
                  tx
                </a>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** Balances for the paper account, or the connected wallet on a live cluster. */
export function AccountPanel({
  demo,
  mode,
  account,
  wallet,
  walletConnected,
  walletValueUsd,
  onReset,
  faucet,
}: {
  mode: "paper" | "wallet";
  account: Account;
  wallet: WalletBalances | null;
  demo: boolean;
  walletConnected: boolean;
  walletValueUsd: number;
  onReset: () => void;
  faucet: ReactNode;
}) {
  if (mode === "wallet") {
    return (
      <Panel
        title={demo ? "Demo wallet" : "Wallet"}
        right={faucet}
        className="shrink-0"
        bodyClassName="px-3 py-2"
      >
        {!walletConnected ? (
          <p className="py-2 text-xs text-muted">
            Connect a wallet to trade and see balances.
          </p>
        ) : (
          <dl className="text-xs">
            <Row label="Value">{wallet ? usd(walletValueUsd) : "—"}</Row>
            <Row label="Test USDC">{wallet ? usd(wallet.usdc) : "—"}</Row>
            <Row label="SOL for fees">{wallet ? num(wallet.sol, 4) : "—"}</Row>
            <Row label="Positions">
              {wallet ? usd(walletValueUsd - wallet.usdc) : "—"}
            </Row>
          </dl>
        )}
      </Panel>
    );
  }

  const positionsValue = account.positions.reduce((s, p) => s + p.valueUsd, 0);
  const pnlPct =
    account.startingUsd > 0 ? (account.pnlUsd / account.startingUsd) * 100 : 0;
  return (
    <Panel
      title="Paper account"
      className="shrink-0"
      right={
        <button
          type="button"
          onClick={onReset}
          className="text-[11px] text-muted hover:text-down"
        >
          Reset
        </button>
      }
      bodyClassName="px-3 py-2"
    >
      <dl className="text-xs">
        <Row label="Equity">{usd(account.equityUsd)}</Row>
        <Row label="PnL">
          <span className={tone(account.pnlUsd)}>
            {signedUsd(account.pnlUsd)} ({signedPct(pnlPct)})
          </span>
        </Row>
        <Row label="Cash">{usd(account.cashUsd)}</Row>
        <Row label="Positions">{usd(positionsValue)}</Row>
        <Row label="Starting cash">{usd(account.startingUsd, 0)}</Row>
      </dl>
    </Panel>
  );
}
