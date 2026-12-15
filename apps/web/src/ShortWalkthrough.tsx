import { useState } from "react";
import { num, signedPct, tone, usd } from "./format";

// Each preset starts at the same opening balance. The example holds the target
// at 2× and assumes fills at the mark, ignoring yield, fees and rounding.
const PRICES = [90, 100, 120, 160, 180] as const;
type Price = (typeof PRICES)[number];
type Outcome = "pending" | "filled" | "failed";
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

function keeperMessage(price: Price, outcome: Outcome) {
  if (price === 100)
    return "One borrowed share costs $100 to replace. Divide that by $50 of short equity to get 2× exposure. Try a move to $90 or $120.";
  if (price === 90)
    return "The share is $10 cheaper to replace. Your $50 grows to $60, a 20% gain on a 10% drop. Leverage is 1.50×, inside the 1.30–2.70× band. The keeper waits.";
  if (price === 180)
    return "Even selling all $175 of collateral leaves the pool $5 short of buying the share back. Short and Leveraged Earn holders lose their entire stakes. The long pool faces an unpaid loan.";
  if (outcome === "failed")
    return `The swap failed. The whole cover rolled back, so the vault still has $175 and the pool still owes one share. The separately published $${price} price and the loss remain.`;
  if (price === 160)
    return outcome === "filled"
      ? "The pool spent $160 to return the entire share. Only $15 remains for Leveraged Earn holders. Closing the debt stops further stock losses but cannot restore the $50 short stake."
      : "Short holders lose their full $50. Leveraged Earn holders absorb the remaining $10 loss, leaving $15 of their $25. The emergency rule calls for buying back the whole share.";
  return outcome === "filled"
    ? "The pool spent $60 to return half a share. It now owes $60 against $30 of short equity, back at 2×. The loss stays, but the next $1 rise costs only 50¢."
    : "The share costs $20 more to replace. Your $50 falls to $30. Debt of $120 divided by $30 gives 4× leverage, above 2.70×. The keeper aims to cut debt to $60.";
}

export function ShortWalkthrough() {
  const [price, setPrice] = useState<Price>(120);
  const [outcome, setOutcome] = useState<Outcome>("pending");
  const short = Math.max(0, collateral - price - mezzClaim);
  const mezz = Math.min(mezzClaim, Math.max(0, collateral - price));
  const canCover = price === 120 || price === 160;
  const cover = canCover ? price - 2 * short : 0;
  const spent = outcome === "filled" ? cover : 0;
  const debt = price - spent;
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
            50¢ to long-pool senior holders (htUSD), 35¢ to Leveraged Earn
            holders (mUSDC) and 15¢ to short holders (xRWA-S). Costs and losses
            can reduce these amounts.
          </p>
        </details>
        <details className="border-t pt-4">
          <summary className="cursor-pointer font-medium text-fg">
            When does the keeper trade?
          </summary>
          <p className="mt-2">
            The target ranges from 1.5× to 2.5× as volatility changes. At a 2×
            target the keeper normally waits between 1.30× and 2.70×. Above that
            band it buys stock back. Below it the pool can borrow and sell more
            if the long pool is healthy and has capacity.
          </p>
          <p className="mt-2">
            A fresh price that crosses a cover threshold can skip the usual
            publishing delay. Below 130% collateral the keeper aims for 160%.
            When short equity is nearly gone it tries to close the entire loan.
          </p>
        </details>
        <details className="border-t pt-4">
          <summary className="cursor-pointer font-medium text-fg">
            How does a flash cover work?
          </summary>
          <p className="mt-2">
            The keeper publishes the new price first. In a separate Solana
            transaction, the program checks the trigger and releases USDY, a
            venue swaps it for stock, and the program measures the stock
            returned before reducing debt. If any step fails, the cover rolls
            back.
          </p>
          <p className="mt-2">
            When buying stock is expensive, the program can instead accept USDC
            for the long pool, including a fee. The long pool then holds cash
            for that portion of the loan.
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
              onClick={() => {
                setPrice(p);
                setOutcome("pending");
              }}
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
              label={
                spent
                  ? "Collateral after buyback"
                  : "Collateral at the new price"
              }
              debt={Math.min(debt, collateral)}
              mezz={mezz}
              short={short}
            />
          </div>
          <dl className="mt-5 grid grid-cols-3 items-end gap-2">
            {[
              { label: "Stock owed", value: debt, color: "bg-fg" },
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
                {short ? num(debt / short) + "×" : "—"}
              </strong>
            </span>
          </div>
          <p className="mt-3 min-h-20 text-[14px] leading-relaxed text-dim">
            {keeperMessage(price, outcome)}
          </p>
        </div>
        <div className="mt-3 flex min-h-11 flex-wrap items-center gap-2 text-[14px] font-medium">
          {canCover && outcome !== "filled" && (
            <button
              type="button"
              onClick={() => setOutcome("filled")}
              className="h-11 bg-fg px-4 text-panel hover:opacity-85"
            >
              {outcome === "failed" ? "Retry" : "Run"} ${cover} cover
            </button>
          )}
          {canCover && outcome === "pending" && (
            <button
              type="button"
              onClick={() => setOutcome("failed")}
              className="h-11 border px-4 hover:bg-hover"
            >
              Fail swap
            </button>
          )}
          {(!canCover || outcome !== "pending") && (
            <button
              type="button"
              onClick={() => {
                setPrice(120);
                setOutcome("pending");
              }}
              className="h-11 border px-4 hover:bg-hover"
            >
              {price === 120 ? "Replay rally" : "Try $120 rally"}
            </button>
          )}
        </div>
        <p className="mt-4 text-[12px] leading-relaxed text-muted">
          Illustration at a fixed 2× target, before fees and yield. On Surfpool,
          the{" "}
          <a href="/app#keeper" className="underline">
            keeper log
          </a>{" "}
          shows flash covers settled with test tokens. See the{" "}
          <a href="/app#yield" className="underline">
            yield breakdown
          </a>{" "}
          for each market.
        </p>
      </figure>
    </div>
  );
}
