/**
 * Technical indicators over a series of closes. Each returns one value per input, with null
 * where there is not yet enough history.
 */

export type IndicatorId = "oracle" | "sma" | "ema" | "bb" | "rsi" | "macd";

export interface IndicatorDef {
  id: IndicatorId;
  label: string;
  /** Overlays draw on the price pane; oscillators get a pane of their own. */
  pane: "price" | "own";
}

export const INDICATORS: IndicatorDef[] = [
  { id: "oracle", label: "Oracle price", pane: "price" },
  { id: "sma", label: "SMA 20", pane: "price" },
  { id: "ema", label: "EMA 50", pane: "price" },
  { id: "bb", label: "Bollinger 20, 2", pane: "price" },
  { id: "rsi", label: "RSI 14", pane: "own" },
  { id: "macd", label: "MACD 12, 26, 9", pane: "own" },
];

export function sma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    out.push(i >= period - 1 ? sum / period : null);
  }
  return out;
}

/** Exponential moving average, seeded with the simple average of the first `period` values. */
export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  const k = 2 / (period + 1);
  let prev: number | null = null;
  let seed = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (prev === null) {
      seed += v;
      if (i === period - 1) prev = seed / period;
      out.push(prev);
    } else {
      prev = v * k + prev * (1 - k);
      out.push(prev);
    }
  }
  return out;
}

export function bollinger(
  values: number[],
  period: number,
  mult: number
): { mid: number | null; upper: number | null; lower: number | null }[] {
  const mid = sma(values, period);
  return values.map((_, i) => {
    const m = mid[i];
    if (m === null || m === undefined)
      return { mid: null, upper: null, lower: null };
    let variance = 0;
    for (let j = i - period + 1; j <= i; j++) variance += (values[j]! - m) ** 2;
    const sd = Math.sqrt(variance / period);
    return { mid: m, upper: m + mult * sd, lower: m - mult * sd };
  });
}

/** Wilder's RSI. */
export function rsi(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = [null];
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    const g = Math.max(d, 0);
    const l = Math.max(-d, 0);
    if (i <= period) {
      gain += g / period;
      loss += l / period;
      out.push(i === period ? toRsi(gain, loss) : null);
    } else {
      gain = (gain * (period - 1) + g) / period;
      loss = (loss * (period - 1) + l) / period;
      out.push(toRsi(gain, loss));
    }
  }
  return values.length === 0 ? [] : out;
}

const toRsi = (gain: number, loss: number) =>
  loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss);

export function macd(
  values: number[],
  fast: number,
  slow: number,
  signal: number
): { macd: number | null; signal: number | null; hist: number | null }[] {
  const f = ema(values, fast);
  const s = ema(values, slow);
  const line = values.map((_, i) =>
    f[i] !== null && s[i] !== null ? f[i]! - s[i]! : null
  );
  // The signal line averages the MACD line from where it starts.
  const start = line.findIndex((v) => v !== null);
  const sig =
    start < 0
      ? line.map(() => null)
      : [
          ...line.slice(0, start).map(() => null),
          ...ema(line.slice(start) as number[], signal),
        ];
  return line.map((m, i) => {
    const sg = sig[i] ?? null;
    return {
      macd: m,
      signal: sg,
      hist: m !== null && sg !== null ? m - sg : null,
    };
  });
}
