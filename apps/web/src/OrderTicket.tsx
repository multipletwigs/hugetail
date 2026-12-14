import { useState } from "react";
import type { Market, Side, Tranche } from "./api";
import { num, price, usd } from "./format";
import {
  TRANCHES,
  sellable,
  trancheInfo,
  type TradingAccount,
} from "./trading";
import { Panel, Row, Segmented } from "./ui";

const FRACTIONS = [0.1, 0.25, 0.5, 1];

/** Buy or sell one tranche of the selected market against the paper account or a wallet. */
export function OrderTicket({
  market,
  tranche,
  onTranche,
  trading,
}: {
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
  const held = trading.held(market.id, tranche);
  const amount = Number(input);
  const valid = input.trim() !== "" && Number.isFinite(amount) && amount > 0;
  const limit =
    side === "buy" ? Math.min(trading.cashUsd, market.caps.maxTradeUsd) : held;
  const overLimit = valid && amount > limit + 1e-9;
  const isBuy = side === "buy";
  const blocked = trading.blockedFor(market.id);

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

  const receive = !valid
    ? "—"
    : isBuy
      ? `${num(amount / info.nav, 4)} ${info.token}`
      : usd(amount * info.nav);
  const notional = valid ? (isBuy ? amount : amount * info.nav) : 0;
  const exposure =
    info.leverage === null
      ? info.terms
      : valid
        ? `${usd(notional * info.leverage, 0)} ${tranche === "long" ? "long" : "short"}`
        : `${info.leverage.toFixed(2)}× ${tranche === "long" ? "long" : "short"}`;

  const label = blocked
    ? blocked
    : busy
      ? "Submitting…"
      : overLimit
        ? isBuy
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

      <div>
        <div className="mb-1 flex items-baseline justify-between">
          <label htmlFor="order-amount" className="label">
            Amount
          </label>
          <button
            type="button"
            onClick={() =>
              setInput(
                String(isBuy ? Math.floor(limit * 100) / 100 : sellable(held))
              )
            }
            className="num text-[11px] text-muted hover:text-fg"
            title="Use the maximum"
          >
            {isBuy ? "Avail " : "Pos "}
            <span className="text-dim">
              {isBuy ? usd(limit) : `${num(held, 4)}`}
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
              ? Math.floor(limit * f * 100) / 100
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
        <Row label="NAV / share">{price(info.nav)}</Row>
        <Row label={isBuy ? "Est. receive" : "Est. proceeds"}>{receive}</Row>
        <Row label={info.leverage === null ? "Yield" : "Exposure"}>
          {exposure}
        </Row>
        <Row label="Position">
          {num(held, 4)}{" "}
          <span className="text-muted">≈ {usd(held * info.nav)}</span>
        </Row>
        <Row label="Max per trade">{usd(market.caps.maxTradeUsd, 0)}</Row>
      </dl>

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

      {confirmed && (
        <p role="status" className="border-l-2 border-up pl-2 text-xs text-dim">
          <span className="text-up">Filled</span> · {confirmed.text}
          {confirmed.signature && trading.explorerUrl(confirmed.signature) && (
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

      <p className="text-[11px] leading-relaxed text-muted">{info.blurb}</p>
    </Panel>
  );
}
