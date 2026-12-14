const formatters = new Map<string, Intl.NumberFormat>();

function fmt(digits: number, style: "decimal" | "currency" = "decimal") {
  const key = `${style}:${digits}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.NumberFormat("en-US", {
      style,
      currency: style === "currency" ? "USD" : undefined,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    formatters.set(key, f);
  }
  return f;
}

/** $1,234.56 */
export const usd = (n: number, digits = 2) => fmt(digits, "currency").format(n);

/** 1,234.56 */
export const num = (n: number, digits = 2) => fmt(digits).format(n);

/** Prices: four decimals under $10, two above. */
export const price = (n: number) => num(n, Math.abs(n) < 10 ? 4 : 2);

/** $12.9K, $1.24M: for pool sizes, where the cents are noise. */
export const usdCompact = (n: number) => {
  const abs = Math.abs(n);
  if (abs >= 1e6) return `$${num(n / 1e6, 2)}M`;
  if (abs >= 1e4) return `$${num(n / 1e3, 1)}K`;
  return usd(n, 0);
};

const isZero = (n: number) => Math.abs(n) < 0.005;
const sign = (n: number) => (isZero(n) ? "" : n > 0 ? "+" : "−");

export const signedUsd = (n: number) => `${sign(n)}${usd(Math.abs(n))}`;
export const signedPct = (n: number, digits = 2) =>
  `${sign(n)}${num(Math.abs(n), digits)}%`;

/** Tailwind text colour for a gain, loss or flat figure. */
export const tone = (n: number) =>
  isZero(n) ? "text-dim" : n > 0 ? "text-up" : "text-down";

/** 4s, 2m, 1h: how long ago a unix-seconds timestamp was. */
export function age(unixSecs: number, nowMs: number) {
  const secs = Math.max(0, Math.round(nowMs / 1000 - unixSecs));
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 3600)}h`;
}

export const clock = (ms: number, utc = false) =>
  new Date(ms).toLocaleTimeString("en-GB", {
    hour12: false,
    timeZone: utc ? "UTC" : undefined,
  });
