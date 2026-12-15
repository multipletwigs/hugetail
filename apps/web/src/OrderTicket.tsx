import { useState, type ReactNode } from "react";
import type { Market, Side, Tranche } from "./api";
import { num, price, usd, signedPct, signedUsd, tone } from "./format";
import {
  TRANCHES,
  earnRoom,
  shortRoom,
  shortExposure,
  positionStats,
  sellable,
  trancheInfo,
  type TradingAccount,
} from "./trading";
import { Panel, Row, Segmented } from "./ui";
import { estimateYield } from "./yieldEstimate";

const FRACTIONS = [0.1, 0.25, 0.5, 1];

/** Buy or sell one tranche of the selected market against the paper account or a wallet. */
export function OrderTicket({
  market,
  tranche,
  onTranche,
  trading,
  setup,
  funding,
  sol,
  usdyRate,
  scenario,
}: {
  scenario: boolean;
  usdyRate: number | null;
  setup: ReactNode;
  funding: ReactNode;
  sol?: number;
  market: Market;
  tranche: Tranche;
  onTranche: (t: Tranche) => void;
  trading: TradingAccount;
}) {
  const [side, setSide] = useState<Side>("buy");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{
    text: string;
    signature?: string;
  } | null>(null);

  const info = trancheInfo(market, tranche);
  const position = trading.position(market.id, tranche);
  const held = position?.shares ?? 0;
  const stats = positionStats(position);
  const isShort = tranche === "short";
  const amount = Number(input);
  const valid = input.trim() !== "" && Number.isFinite(amount) && amount > 0;
  const isBuy = side === "buy";
  const mintEarn = isBuy && tranche === "mezz";
  const buyingShort = isBuy && isShort;
  const room = buyingShort
    ? shortRoom(market)
    : mintEarn
      ? earnRoom(market)
      : Infinity;
  const full = room === 0;
  const limit = isBuy
    ? Math.min(trading.cashUsd, market.caps.maxTradeUsd, room)
    : held;
  // Convert through integer microdollars so MAX never loses a cent to float rounding.
  const buyCents = Math.floor(Math.round(limit * 1e6) / 10_000);
  const overLimit = valid && amount > limit + 1e-9;
  const blocked =
    trading.blockedFor(market.id) ??
    (full
      ? buyingShort
        ? "No short capacity available"
        : "No capacity for new deposits"
      : null);
  // Opening a new token account also needs rent. Existing holders can still sell with just the fee.
  const lowSol =
    sol !== undefined && sol < (isBuy && !held ? 0.00205 : 0.000005);
  const needsFunds =
    !blocked && !!funding && (lowSol || (isBuy && trading.cashUsd < 0.01));

  function reset() {
    setInput("");
    setError(null);
    setConfirmed(null);
  }

  async function submit() {
    setBusy(true);
    setError(null);
    setConfirmed(null);
    const text = isBuy
      ? `${info.buy} ${usd(amount)} of ${info.token}`
      : `${info.sell} ${num(amount, 4)} ${info.token}`;
    try {
      const signature = await trading.trade(market.id, tranche, side, amount);
      setConfirmed({ text, signature: signature || undefined });
      setInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Trade failed");
    } finally {
      setBusy(false);
    }
  }

  const receive =
    !valid || overLimit || info.nav <= 0
      ? "—"
      : isBuy
        ? `${num(amount / info.nav, 4)} ${info.token}`
        : usd(amount * info.nav);
  const notional = valid ? (isBuy ? amount : amount * info.nav) : 0;
  const preview = valid && !overLimit;
  const estimate =
    (tranche === "senior" || tranche === "mezz") && usdyRate !== null
      ? estimateYield(
          market,
          tranche,
          usdyRate,
          held * info.nav,
          preview ? (isBuy ? notional : -notional) : 0
        )
      : null;
  const exposure =
    info.leverage === null
      ? null
      : valid
        ? `${usd(notional * info.leverage, 0)} ${tranche === "long" ? "long" : "short"}`
        : `${info.leverage.toFixed(2)}× ${tranche === "long" ? "long" : "short"}`;

  const label = blocked
    ? blocked
    : busy
      ? "Submitting…"
      : overLimit
        ? amount > room
          ? "Exceeds remaining capacity"
          : isBuy
            ? "Exceeds balance or trade limit"
            : "Exceeds position"
        : `${isBuy ? info.buy : info.sell} ${info.token}`;

  return (
    <Panel
      title="Order ticket"
      className="shrink-0"
      right={<span className="num text-[11px] text-dim">{market.symbol}</span>}
      bodyClassName="flex flex-col gap-3 p-3"
    >
      <Segmented
        label="Tranche"
        columns={2}
        value={tranche}
        onChange={(t) => {
          onTranche(t);
          reset();
        }}
        options={TRANCHES.map((t) => ({
          value: t,
          label: trancheInfo(market, t).kind,
        }))}
        tone={() => "bg-raised text-accent"}
      />

      {setup ?? (
        <>
          <Segmented
            label="Side"
            value={side}
            onChange={(s) => {
              setSide(s);
              reset();
            }}
            options={[
              { value: "buy" as const, label: info.buy },
              { value: "sell" as const, label: info.sell },
            ]}
            tone={(s) =>
              s === "buy" ? "bg-up/15 text-up" : "bg-down/15 text-down"
            }
          />

          {mintEarn && (
            <div className="border-l-2 border-accent bg-raised px-2.5 py-2 text-xs">
              <div className="flex items-baseline justify-between font-medium">
                <span>Earn capacity left</span>
                <span className="num">{usd(room)}</span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-dim">
                {full
                  ? "Minting is closed until the short pool needs more protection. Existing shares can still be redeemed within pool limits."
                  : `Deposits fill the gap to ${market.shortPool.targetCrPct}% short collateral. Capacity is shared across wallets.`}
              </p>
            </div>
          )}
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <label htmlFor="order-amount" className="label">
                Amount
              </label>
              <button
                type="button"
                onClick={() =>
                  setInput(String(isBuy ? buyCents / 100 : sellable(held)))
                }
                className="num text-[11px] text-muted hover:text-fg"
                disabled={limit <= 0}
                title="Use the maximum"
              >
                {buyingShort || mintEarn ? "Max " : isBuy ? "Avail " : "Pos "}
                <span className="text-dim">
                  {isBuy ? usd(buyCents / 100) : `${num(held, 4)}`}
                </span>
              </button>
            </div>
            <div
              className={`flex h-10 items-center border bg-bg transition-colors ${
                overLimit
                  ? "border-down focus-within:border-down"
                  : "focus-within:border-accent"
              }`}
            >
              <input
                id="order-amount"
                disabled={full}
                type="number"
                inputMode="decimal"
                min="0"
                step="any"
                placeholder="0.00"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    valid &&
                    !overLimit &&
                    !busy &&
                    !needsFunds &&
                    !blocked
                  ) {
                    void submit();
                  }
                }}
                className="num h-full min-w-0 flex-1 bg-transparent px-3 text-base outline-none placeholder:text-muted/60"
              />
              <span className="num pr-3 text-[11px] text-muted">
                {isBuy ? "USD" : info.token}
              </span>
            </div>
            <div className="mt-1.5 grid grid-cols-4 gap-px bg-line p-px">
              {FRACTIONS.map((f) => {
                const value = isBuy
                  ? Math.floor(buyCents * f) / 100
                  : sellable(held, f);
                return (
                  <button
                    key={f}
                    type="button"
                    disabled={value <= 0}
                    onClick={() => setInput(String(value))}
                    className="num h-6 bg-panel text-[11px] text-dim transition-colors hover:bg-hover hover:text-fg disabled:text-muted/50 disabled:hover:bg-panel"
                  >
                    {f === 1 ? "MAX" : `${f * 100}%`}
                  </button>
                );
              })}
            </div>
          </div>

          <dl className="border-y py-1.5 text-xs">
            {buyingShort && (
              <>
                <Row label="Wallet balance">{usd(trading.cashUsd)}</Row>
                <Row label="Short capacity left">{usd(room)}</Row>
              </>
            )}
            <Row label="NAV / share">
              {isShort ? num(info.nav, 6) : price(info.nav)}
            </Row>
            <Row label={isBuy ? "Est. receive" : "Est. proceeds"}>
              {receive}
            </Row>
            {isShort ? (
              <Row label="Leverage / target">
                {num(market.tranches.short.leverage)}×{" "}
                <span className="text-muted">
                  / {num(market.tranches.short.targetLeverage)}×
                </span>
              </Row>
            ) : (
              info.leverage !== null && <Row label="Exposure">{exposure}</Row>
            )}
            <Row label="Position">
              {num(held, 4)}{" "}
              <span className="text-muted">≈ {usd(held * info.nav)}</span>
            </Row>
            {held > 0 && (
              <>
                <Row label="Avg entry NAV">
                  {stats ? num(stats.entry, 6) : "—"}
                </Row>
                <Row label="Unrealized P&L">
                  {stats ? (
                    <span className={tone(stats.pnl)}>
                      {signedUsd(stats.pnl)} ({signedPct(stats.pct)})
                    </span>
                  ) : (
                    <span title="Complete trade history unavailable">—</span>
                  )}
                </Row>
              </>
            )}
            {isShort && (
              <>
                <Row label="Short exposure">
                  {usd(shortExposure(market, held, side, 0))}
                </Row>
                {preview && (
                  <Row label="Est. after order">
                    {usd(shortExposure(market, held, side, amount))} short
                  </Row>
                )}
              </>
            )}
            {mintEarn ? (
              <Row label="Wallet balance">{usd(trading.cashUsd)}</Row>
            ) : !isShort || (buyingShort && market.caps.maxTradeUsd < room) ? (
              <Row label="Max per trade">{usd(market.caps.maxTradeUsd, 0)}</Row>
            ) : null}
          </dl>
          {info.leverage === null && (
            <div className="-mt-1.5 border-b pb-1">
              <dl className="text-xs">
                <Row label={preview ? "Est. APR after order" : "Est. APR"}>
                  {estimate ? (
                    <span className="font-semibold text-up">
                      {num(estimate.aprPct)}%
                    </span>
                  ) : (
                    "—"
                  )}
                </Row>
                {estimate && (estimate.positionUsd > 0 || preview) && (
                  <Row label={`On ${usd(estimate.positionUsd)}`}>
                    {usd(estimate.annualUsd / 12)}/mo{" "}
                    <span className="text-muted">·</span>{" "}
                    {usd(estimate.annualUsd)}/yr
                  </Row>
                )}
              </dl>
              <div className="flex items-baseline justify-between gap-1 py-1 text-[11px] text-muted">
                <span>
                  {usdyRate === null
                    ? "USDY APY unavailable"
                    : !estimate
                      ? "Yield estimate unavailable"
                      : scenario
                        ? `Scenario · ${usdyRate}% USDY growth`
                        : `Ondo USDY · ${num(usdyRate)}% APY`}
                </span>
                <a href="#yield" className="shrink-0 text-info hover:underline">
                  Yield model
                </a>
              </div>
            </div>
          )}

          {needsFunds ? (
            <div className="space-y-1.5">
              {funding}
              <p className="text-[11px] leading-relaxed text-dim">
                {lowSol
                  ? "Low SOL for fees. The faucet also tops up SOL."
                  : "Add test funds to your wallet to buy this instrument."}
              </p>
            </div>
          ) : (
            <button
              type="button"
              disabled={!valid || overLimit || busy || blocked !== null}
              onClick={submit}
              className={`h-9 text-[13px] font-semibold transition-opacity disabled:opacity-35 ${
                blocked
                  ? "bg-raised text-dim"
                  : isBuy
                    ? "bg-up text-bg hover:opacity-90"
                    : "bg-down text-bg hover:opacity-90"
              }`}
            >
              {label}
            </button>
          )}

          {confirmed && (
            <p
              role="status"
              className="border-l-2 border-up pl-2 text-xs text-dim"
            >
              <span className="text-up">Filled</span> · {confirmed.text}
              {confirmed.signature &&
                trading.explorerUrl(confirmed.signature) && (
                  <>
                    {" · "}
                    <a
                      href={trading.explorerUrl(confirmed.signature)!}
                      target="_blank"
                      rel="noreferrer"
                      className="text-info hover:underline"
                    >
                      View tx
                    </a>
                  </>
                )}
            </p>
          )}
          {error && (
            <p
              role="alert"
              className="border-l-2 border-down pl-2 text-xs text-down"
            >
              {error}
            </p>
          )}
        </>
      )}
      <p className="text-[11px] leading-relaxed text-muted">
        {info.blurb}
        {tranche === "short" && (
          <a
            className="ml-1 text-info hover:underline"
            href="/#shorting"
            target="_blank"
            rel="noreferrer"
          >
            See a $50 example ↗
          </a>
        )}
      </p>
    </Panel>
  );
}
