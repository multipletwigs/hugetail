import { useEffect, useState, type ReactNode } from "react";
import { Logo } from "./ui";

const STEP_MS = 3400;

const STEPS = [
  "You open a 3× long on a stock.",
  "The price drops sharply.",
  "On margin, you are liquidated and left with nothing. On Hugetail, the pool rebalances itself and you keep your token, at a lower value.",
  "When the price recovers, the margin trader is out. You are still in.",
];

/**
 * A worked example, before fees: $100 in a 3× long while the stock falls 33% and recovers.
 * On margin the equity is gone at the bottom. A Hugetail pool that rebalances at its 135% and
 * 165% collateral bounds keeps about $26 at the bottom and is back to about $82.
 */
const X = [0, 80, 160, 230, 300, 370, 450, 530, 600];
const STOCK = [100, 100, 93, 78, 67, 72, 86, 96, 100];
const HUGETAIL = [100, 100, 79, 44, 26, 33, 54, 73, 82];
const MARGIN = [100, 100, 79, 34, 0];
/** The point of the example each step has reached. */
const AT = [1, 3, 4, 8];

const W = 600;
const H = 195;
const y = (value: number) => 180 - value * 1.5;
const path = (values: number[]) =>
  values.map((v, i) => `${i === 0 ? "M" : "L"}${X[i]},${y(v)}`).join(" ");
const BOTTOM = { x: X[4]!, margin: y(0), hugetail: y(HUGETAIL[4]!) };

const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function Stat({
  label,
  value,
  note,
  swatch,
  valueClass = "",
}: {
  label: ReactNode;
  value: number;
  note?: string;
  swatch: string;
  valueClass?: string;
}) {
  return (
    <div className="min-w-0">
      <dt className="flex h-5 items-center gap-1.5 text-[12px] text-muted sm:text-[13px]">
        <span className={`h-0.5 w-3 shrink-0 ${swatch}`} aria-hidden />
        {label}
      </dt>
      <dd
        className={`num mt-1 text-[20px] font-medium transition-colors duration-500 sm:text-[22px] ${valueClass}`}
      >
        ${value}
      </dd>
      <dd
        className={`min-h-[1.1rem] text-[12px] font-medium ${valueClass || "text-muted"}`}
      >
        {note}
      </dd>
    </div>
  );
}

/**
 * A four-step loop that shows the one idea behind the protocol on a single chart: through the
 * same price drop a margin position is liquidated, while a Hugetail position is rebalanced and
 * survives. The steps can also be picked by hand, and the loop does not run for viewers who
 * ask for reduced motion.
 */
export function ProtocolAnimation() {
  const [auto, setAuto] = useState(() => !reducedMotion());
  // Without motion, show the outcome.
  const [step, setStep] = useState(() => (reducedMotion() ? 3 : 0));

  useEffect(() => {
    if (!auto) return;
    const timer = setInterval(
      () => setStep((s) => (s + 1) % STEPS.length),
      STEP_MS
    );
    return () => clearInterval(timer);
  }, [auto]);

  const at = AT[step]!;
  const liquidated = step >= 2;
  // The lines are revealed left to right up to the current point. Restarting the loop snaps
  // back to the start instead of wiping the chart backwards.
  const reveal = {
    transform: `scaleX(${X[at]! / W})`,
    transition: step === 0 ? "none" : "transform 1.4s ease-in-out",
  };

  return (
    <figure className="border bg-panel p-4 sm:p-6">
      <dl className="grid grid-cols-3 gap-3 border-b pb-4 sm:gap-6">
        <Stat label="xStock price" value={STOCK[at]!} swatch="bg-line-strong" />
        <Stat
          label="Normal margin"
          value={MARGIN[Math.min(at, MARGIN.length - 1)]!}
          note={liquidated ? "Liquidated" : "3× long"}
          swatch="bg-down"
          valueClass={liquidated ? "text-down" : ""}
        />
        <Stat
          label={<Logo size={14} />}
          value={HUGETAIL[at]!}
          note={
            step === 2
              ? "Pool rebalancing"
              : step === 3
                ? "Still holding"
                : "3× long"
          }
          swatch="bg-up"
          valueClass={step === 3 ? "text-up" : ""}
        />
      </dl>

      <svg viewBox={`0 0 ${W} ${H}`} className="mt-4 w-full" aria-hidden>
        <defs>
          <clipPath id="protocol-reveal">
            <rect x="0" y="0" width={W} height={H} style={reveal} />
          </clipPath>
        </defs>
        {[0, 50, 100].map((v) => (
          <line
            key={v}
            x1="0"
            x2={W}
            y1={y(v)}
            y2={y(v)}
            className="stroke-line"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        <g
          clipPath="url(#protocol-reveal)"
          fill="none"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path
            d={path(STOCK)}
            className="stroke-line-strong"
            strokeWidth="2"
            strokeDasharray="5 5"
            vectorEffect="non-scaling-stroke"
          />
          {/* After liquidation the margin position stays at zero. */}
          <path
            d={`${path(MARGIN)} L${W},${y(0)}`}
            className="stroke-down"
            strokeWidth="2.5"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d={path(HUGETAIL)}
            className="stroke-up"
            strokeWidth="2.5"
            vectorEffect="non-scaling-stroke"
          />
        </g>
        <g
          className="transition-opacity duration-500"
          style={{ opacity: liquidated ? 1 : 0 }}
        >
          <g
            className="stroke-down"
            strokeWidth="2.5"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          >
            <line
              x1={BOTTOM.x - 7}
              y1={BOTTOM.margin - 7}
              x2={BOTTOM.x + 7}
              y2={BOTTOM.margin + 7}
            />
            <line
              x1={BOTTOM.x + 7}
              y1={BOTTOM.margin - 7}
              x2={BOTTOM.x - 7}
              y2={BOTTOM.margin + 7}
            />
          </g>
          <circle
            cx={BOTTOM.x}
            cy={BOTTOM.hugetail}
            r="6"
            className="fill-panel stroke-accent"
            strokeWidth="2.5"
          />
        </g>
      </svg>
      <div className="mt-1 flex justify-between text-[12px] text-muted">
        <span>
          Value of a $100 position
          <span className="hidden sm:inline">
            {" "}
            · grid lines at $0, $50 and $100
          </span>
        </span>
        <span
          className="flex items-center gap-1.5 transition-opacity duration-500"
          style={{ opacity: liquidated ? 1 : 0 }}
        >
          <span
            className="h-2 w-2 rounded-full border-2 border-accent"
            aria-hidden
          />
          pool rebalances
        </span>
      </div>

      <figcaption className="mt-5 flex flex-wrap items-start justify-between gap-4 border-t pt-5">
        <div className="max-w-xl flex-1 basis-64 text-[14px] leading-relaxed">
          {/* Every caption sits in the same grid cell, so the box is always as tall as the
              longest one and the page does not move when the step changes. */}
          <div className="grid">
            {STEPS.map((text, i) => (
              <p
                key={i}
                aria-hidden={i !== step}
                className={`col-start-1 row-start-1 ${i === step ? "" : "invisible"}`}
              >
                <span className="num mr-2 text-[13px] text-muted">
                  0{i + 1}
                </span>
                {text}
              </p>
            ))}
          </div>
          <p className="mt-2 text-[13px] text-muted">
            Example: $100 at 3× through a 33% drop and full recovery, before
            fees.
          </p>
        </div>
        <div className="flex gap-1.5" role="group" aria-label="Steps">
          {STEPS.map((_, i) => (
            <button
              key={i}
              type="button"
              aria-label={`Step ${i + 1}`}
              aria-pressed={i === step}
              onClick={() => {
                setAuto(false);
                setStep(i);
              }}
              className="flex h-6 w-6 items-center justify-center"
            >
              <span
                className={`h-1.5 transition-all duration-300 ${
                  i === step ? "w-6 bg-fg" : "w-3 bg-line-strong"
                }`}
              />
            </button>
          ))}
        </div>
      </figcaption>
    </figure>
  );
}
