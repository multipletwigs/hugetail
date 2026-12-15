import type { ReactNode } from "react";
import { useTickDirection } from "./hooks";

export function DataCredit() {
  return (
    <a
      href="https://www.coingecko.com/en/api"
      target="_blank"
      rel="noopener noreferrer"
      className="whitespace-nowrap underline underline-offset-2 hover:text-fg"
    >
      Powered by Coingecko API
    </a>
  );
}

/** A terminal pane: flat, edge to edge, separated from its neighbours by hairlines. */
export function Panel({
  title,
  right,
  children,
  className = "",
  bodyClassName = "",
}: {
  title?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={`flex min-h-0 flex-col bg-panel ${className}`}>
      {title !== undefined && (
        <header className="flex h-8 shrink-0 items-center justify-between gap-3 border-b px-3">
          <h2 className="label text-dim">{title}</h2>
          {right}
        </header>
      )}
      <div className={`min-h-0 flex-1 ${bodyClassName}`}>{children}</div>
    </section>
  );
}

/** A number that flashes green or red and keeps that colour after it ticks up or down. */
export function Ticking({
  value,
  children,
  className = "",
  colour = true,
}: {
  value: number;
  children: ReactNode;
  className?: string;
  colour?: boolean;
}) {
  const { dir, n } = useTickDirection(value);
  return (
    <span
      key={n}
      className={`num rounded-sm ${dir === "up" ? "flash-up" : dir === "down" ? "flash-down" : ""} ${
        colour && dir ? (dir === "up" ? "text-up" : "text-down") : ""
      } ${className}`}
    >
      {children}
    </span>
  );
}

/** Label on the left, figure on the right. */
export function Row({
  label,
  children,
  className = "",
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`flex items-baseline justify-between gap-3 py-[3px] ${className}`}
    >
      <dt className="truncate text-dim">{label}</dt>
      <dd className="num text-right whitespace-nowrap">{children}</dd>
    </div>
  );
}

/** A tight segmented control. */
export function Segmented<T extends string>({
  options,
  columns = options.length,
  value,
  onChange,
  label,
  tone,
}: {
  options: { value: T; label: ReactNode }[];
  columns?: number;
  value: T;
  onChange: (value: T) => void;
  label: string;
  /** Colour for the active option; defaults to neutral. */
  tone?: (value: T) => string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className="grid gap-px rounded-sm bg-line p-px"
      style={{
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      }}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(o.value)}
            className={`h-7 truncate px-2 text-xs font-medium transition-colors ${
              active
                ? (tone?.(o.value) ?? "bg-raised text-fg")
                : "bg-panel text-muted hover:bg-hover hover:text-dim"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** A small inline tag. */
export function Tag({
  children,
  className = "text-dim border-line-strong",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex h-[18px] items-center rounded-sm border px-1.5 text-[10px] font-semibold tracking-wider uppercase ${className}`}
    >
      {children}
    </span>
  );
}

/** A 24h price line, scaled to its own range. */
export function Sparkline({
  points,
  up,
  width = 72,
  height = 22,
}: {
  points: number[];
  up: boolean;
  width?: number;
  height?: number;
}) {
  if (points.length < 2) return <svg width={width} height={height} />;
  const step = Math.max(1, Math.floor(points.length / 60));
  const pts = points.filter(
    (_, i) => i % step === 0 || i === points.length - 1
  );
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const d = pts
    .map((v, i) => {
      const x = (i / (pts.length - 1)) * width;
      const y = height - 1 - ((v - min) / span) * (height - 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg width={width} height={height} aria-hidden className="shrink-0">
      <polyline
        points={d}
        fill="none"
        strokeWidth="1.25"
        strokeLinejoin="round"
        className={up ? "stroke-up" : "stroke-down"}
      />
    </svg>
  );
}

/**
 * Where a pool's collateral ratio sits against its rebalancing band: the band is shaded, the
 * target is a tick and the live ratio a marker.
 */
export function BandGauge({
  value,
  lower,
  target,
  upper,
}: {
  value: number | null;
  lower: number;
  target: number;
  upper: number;
}) {
  const min = 100;
  const max = Math.max(upper + 40, 220);
  const pos = (v: number) =>
    `${((Math.min(Math.max(v, min), max) - min) / (max - min)) * 100}%`;
  const state =
    value === null
      ? "none"
      : value < lower
        ? "below"
        : value > upper
          ? "above"
          : "in";
  const marker =
    state === "below" ? "bg-down" : state === "above" ? "bg-accent" : "bg-up";

  return (
    <div>
      <div className="relative h-1.5 bg-raised">
        <div
          className="absolute inset-y-0 bg-up/20"
          style={{
            left: pos(lower),
            width: `calc(${pos(upper)} - ${pos(lower)})`,
          }}
        />
        <div
          className="absolute -inset-y-0.5 w-px bg-dim/60"
          style={{ left: pos(target) }}
        />
        {value !== null && (
          <div
            className={`absolute -inset-y-1 w-[3px] -translate-x-1/2 transition-[left] duration-500 ${marker}`}
            style={{ left: pos(value) }}
          />
        )}
      </div>
      <div className="num relative mt-1 h-3 text-[10px] text-muted">
        <span
          className="absolute -translate-x-1/2"
          style={{ left: pos(lower) }}
        >
          {lower}
        </span>
        <span
          className="absolute -translate-x-1/2"
          style={{ left: pos(target) }}
        >
          {target}
        </span>
        <span
          className="absolute -translate-x-1/2"
          style={{ left: pos(upper) }}
        >
          {upper}
        </span>
      </div>
    </div>
  );
}

/** A thin fill bar for utilisation figures. */
export function Meter({ pct, warnAt = 80 }: { pct: number; warnAt?: number }) {
  const clamped = Math.min(Math.max(pct, 0), 100);
  return (
    <div className="h-1 bg-raised">
      <div
        className={`h-full transition-[width] duration-500 ${pct >= warnAt ? "bg-accent" : "bg-info/70"}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}

/** The Mirror logo: a long (up) and a short (down) triangle splitting one square, then the wordmark. */
export function Logo({ size = 19 }: { size?: number }) {
  return (
    <div
      className="flex items-center"
      style={{ gap: size * 0.42 }}
      role="img"
      aria-label="Hugetail"
    >
      <svg
        width={size * 0.9}
        height={size * 0.9}
        viewBox="0 0 44 44"
        aria-hidden
      >
        <path d="M2 42 L22 2 L22 42 Z" className="fill-up" />
        <path d="M24 2 L42 2 L24 42 Z" className="fill-down" />
      </svg>
      <span
        aria-hidden
        className="font-display leading-none font-medium tracking-[-0.035em]"
        style={{ fontSize: size }}
      >
        huge<span className="text-muted">tail</span>
      </span>
    </div>
  );
}
