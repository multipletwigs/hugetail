import type { AppState, Market } from "./api";
import { clock, num, usd } from "./format";

export function YieldBreakdown({
  market,
  rate,
  onRate,
  scenario,
  quote,
}: {
  market: Market;
  rate: number | null;
  onRate: (value: number | null) => void;
  scenario: boolean;
  quote: AppState["usdyYield"];
}) {
  const data = market.yieldBreakdown;
  if (!data) return <p className="p-3 text-xs">Waiting for yield data…</p>;
  const { senior, mezz } = market.tranches;
  const { vaultUsd } = market.shortPool;
  const gain = rate === null ? null : (vaultUsd * rate) / 100;
  const fee = (data.financedUsd * senior.feeAprPct) / 100;
  const splits = [
    { label: "Senior", pct: senior.carrySharePct, color: "bg-info" },
    { label: "Leveraged Earn", pct: mezz.carrySharePct, color: "bg-accent" },
    { label: "Short", pct: data.shortSharePct, color: "bg-up" },
  ];
  const { lastCredit } = data;

  return (
    <div className="@container text-xs">
      <div className="grid divide-y @xl:grid-cols-[1.25fr_1fr] @xl:divide-x @xl:divide-y-0">
        <section className="space-y-2 px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <a
              className="text-info hover:underline"
              href="https://ondo.finance/usdy"
              target="_blank"
              rel="noreferrer"
              title={
                quote
                  ? "Checked " + new Date(quote.fetchedAt).toLocaleString()
                  : undefined
              }
            >
              Ondo USDY ↗{" "}
              {quote ? num(quote.apyPct) + "% APY" : "· APY unavailable"}
            </a>
            {scenario && (
              <button
                type="button"
                className="text-info hover:underline"
                onClick={() => onRate(null)}
              >
                Reset to Ondo
              </button>
            )}
          </div>
          <label className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-medium">
              {scenario ? "What-if growth" : "Est. annual USDY gain"}
            </span>
            <span className="num">
              {gain !== null && rate !== null
                ? (scenario ? num(rate, 2) + "% · " : "") + usd(gain)
                : "—"}
            </span>
            <input
              type="range"
              aria-label="Model annual USDY growth"
              aria-valuetext={
                rate === null ? "Choose a scenario" : num(rate, 2) + "%"
              }
              min={0}
              max={Math.max(10, quote?.apyPct ?? 0)}
              step={0.05}
              value={rate ?? 0}
              onChange={(event) => onRate(event.currentTarget.valueAsNumber)}
              className="w-full accent-[var(--info)]"
            />
          </label>
          <div
            className="flex h-2 overflow-hidden rounded-sm bg-raised"
            aria-hidden
          >
            {splits.map(({ label, pct, color }) => (
              <span
                key={label}
                className={color}
                style={{ width: pct + "%" }}
              />
            ))}
          </div>
          <dl className="space-y-1" aria-live="polite">
            {splits.map(({ label, pct, color }) => (
              <div
                key={label}
                className="flex items-baseline justify-between gap-1"
              >
                <dt>
                  <span
                    className={`mr-1.5 inline-block size-2 rounded-[1px] ${color}`}
                  />
                  {label} <span className="text-muted">{pct}%</span>
                </dt>
                <dd className="num">
                  {gain === null ? "—" : usd((gain * pct) / 100)}
                </dd>
              </div>
            ))}
          </dl>
          <p className="text-[11px] text-muted">
            Current pool · {usd(vaultUsd)} in collateral. Estimates assume fixed
            balances before costs and solvency limits. Move the slider to model
            a different rate in the ticket.
          </p>
        </section>
        <section className="space-y-2 px-3 py-2.5">
          <div className="flex flex-wrap justify-between gap-1 font-medium">
            <span>Long → Senior</span>
            <span className="num">{usd(fee)}/yr</span>
          </div>
          <p className="text-[11px] text-dim">
            {senior.feeAprPct}% financing fee on {usd(data.financedUsd)} after
            excluding idle cash. Separate from USDY gains.
          </p>
          <div className="space-y-1 border-t pt-2 text-[11px] text-dim">
            <div className="flex justify-between gap-1">
              <span>USDY price</span>
              <span className="num">{usd(data.usdyPrice, 6)}</span>
            </div>
            <div className="flex justify-between gap-1">
              <span>Gain awaiting accrual</span>
              <span className="num">{usd(data.eligibleGainUsd, 6)}</span>
            </div>
            <div className="pt-1 font-medium text-fg">
              Last credit per token{lastCredit && " · " + clock(lastCredit.ts)}
            </div>
            {lastCredit ? (
              <dl className="space-y-1">
                <div className="flex justify-between gap-1">
                  <dt>Senior</dt>
                  <dd className="num">{usd(lastCredit.seniorPerToken, 6)}</dd>
                </div>
                <div className="flex justify-between gap-1">
                  <dt>Leveraged Earn</dt>
                  <dd className="num">
                    {usd(lastCredit.leveragedPerToken, 6)}
                  </dd>
                </div>
              </dl>
            ) : (
              <span>No index increase observed this session.</span>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
