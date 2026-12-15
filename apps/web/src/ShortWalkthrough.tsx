import { useState } from "react";
import { num, signedPct, tone, usd } from "./format";

// One price move from $100, before rebalancing, fees and yield.
const PRICES = [90, 100, 120, 160, 180] as const;
type Price = (typeof PRICES)[number];
const collateral = 175;
const mezzClaim = 25;
const openingShort = 50;

function Allocation({
  label,
  debt,
  mezz,
  short,
}: {
  label: string;
  debt: number;
  mezz: number;
  short: number;
}) {
  return (
    <div>
      <div className="mb-2 flex justify-between text-[13px] text-dim">
        <span>{label}</span>
        <span className="num">{usd(debt + mezz + short, 0)}</span>
      </div>
      <div className="flex h-4 bg-raised" aria-hidden>
        {[
          { value: debt, color: "bg-fg" },
          { value: mezz, color: "bg-accent" },
          { value: short, color: "bg-info" },
        ].map(({ value, color }) => (
          <div
            key={color}
            className={`${color} motion-safe:transition-[width] motion-safe:duration-300`}
            style={{ width: `${(value / collateral) * 100}%` }}
          />
        ))}
      </div>
    </div>
  );
}

const priceImpact: Record<Price, string> = {
  90: "The share costs $10 less to replace. Your $50 grows to $60, a 20% gain on a 10% drop.",
  100: "Your $50 backs a $100 short position, giving you 2× exposure.",
  120: "The share costs $20 more to replace. Your $50 falls to $30, a 40% loss on a 20% rise.",
  160: "You lose your full $50. Leveraged Earn holders lose the next $10, leaving them $15.",
  180: "The pool owes $180 with only $175 in collateral. Both positions are wiped out, and the long pool is still owed $5.",
};

export function ShortWalkthrough() {
  const [price, setPrice] = useState<Price>(120);
  const short = Math.max(0, collateral - price - mezzClaim);
  const mezz = Math.min(mezzClaim, Math.max(0, collateral - price));
  const change = (short / openingShort - 1) * 100;

  return (
    <div className="grid items-start gap-8 lg:grid-cols-[0.82fr_1.18fr] lg:gap-16">
      <div className="space-y-6 text-[15px] leading-relaxed text-dim">
        <ol className="space-y-5">
          {[
            [
              "Borrow one share",
              "The long pool lends a $100 tokenized share. The short pool sells it for $100 and owes one share back, whatever it costs later.",
            ],
            [
              "Build a $175 pool",
              "Add $50 from short holders and $25 from Leveraged Earn holders to the $100 sale. In the model, the pool holds the $175 in USDY to earn Treasury bill yield.",
            ],
            [
              "Work out your share",
              "Set aside the cost of buying back the stock, then up to $25 for Leveraged Earn holders. The rest belongs to short holders. When you sell your short tokens back, the pool burns them, closes your slice of the debt and pays you in USDC.",
            ],
          ].map(([title, body], i) => (
            <li key={title} className="flex gap-4">
              <span className="num pt-0.5 text-[13px] text-muted">
                0{i + 1}
              </span>
              <div>
                <h3 className="mb-1 text-[17px] font-medium text-fg">
                  {title}
                </h3>
                <p>{body}</p>
              </div>
            </li>
          ))}
        </ol>
        <details className="border-t pt-4">
          <summary className="cursor-pointer font-medium text-fg">
            Who gets the yield?
          </summary>
          <p className="mt-2">
            For each $1 of eligible USDY appreciation, the model aims to give
            50¢ to Earn holders (htUSD), 35¢ to Leveraged Earn
            holders (xhtUSD) and 15¢ to short holders (xRWA-S). Costs and losses
            can reduce these amounts.
          </p>
        </details>
      </div>

      <figure className="min-w-0 border bg-panel p-4 sm:p-6">
        <figcaption className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-medium">Move the stock price</span>
          <span className="text-[13px] text-muted">One move from $100</span>
        </figcaption>
        <div
          role="group"
          aria-label="Stock price"
          className="num mt-4 grid grid-cols-5 gap-px bg-line p-px text-[13px] sm:text-[15px]"
        >
          {PRICES.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={price === p}
              onClick={() => setPrice(p)}
              className={`h-11 ${price === p ? "bg-fg text-panel" : "bg-panel hover:bg-hover"}`}
            >
              ${p}
            </button>
          ))}
        </div>
        <div aria-live="polite" aria-atomic="true">
          <div className="mt-6 space-y-4">
            <Allocation
              label="Opening collateral"
              debt={100}
              mezz={25}
              short={50}
            />
            <Allocation
              label="Collateral at the new price"
              debt={Math.min(price, collateral)}
              mezz={mezz}
              short={short}
            />
          </div>
          <dl className="mt-5 grid grid-cols-3 items-end gap-2">
            {[
              { label: "Stock owed", value: price, color: "bg-fg" },
              { label: "Leveraged Earn", value: mezz, color: "bg-accent" },
              { label: "Your short", value: short, color: "bg-info" },
            ].map(({ label, value, color }) => (
              <div key={label}>
                <dt className="flex items-center gap-1.5 text-[12px] text-dim sm:text-[13px]">
                  <span aria-hidden className={`size-2 shrink-0 ${color}`} />
                  {label}
                </dt>
                <dd className="num mt-1 text-[21px]">{usd(value, 0)}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-5 flex flex-wrap justify-between gap-1 border-t pt-4 text-[14px]">
            <span>
              Short return{" "}
              <strong className={`num ${tone(change)}`}>
                {signedPct(change, 0)}
              </strong>
            </span>
            <span>
              Leverage{" "}
              <strong className="num">
                {short ? num(price / short) + "×" : "—"}
              </strong>
            </span>
          </div>
          <p className="mt-3 min-h-16 text-[14px] leading-relaxed text-dim">
            {priceImpact[price]}
          </p>
        </div>
        <p className="mt-4 text-[12px] leading-relaxed text-muted">
          Values shown before rebalancing, fees and yield.
        </p>
      </figure>
    </div>
  );
}
