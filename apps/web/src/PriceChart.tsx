import { useEffect, useRef, useState } from "react";
import {
  AreaSeries,
  ColorType,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import { fetchHistory, type ChartRange, type PriceTick } from "./api";

const RANGES: { range: ChartRange; label: string }[] = [
  { range: "1h", label: "1H" },
  { range: "1d", label: "1D" },
  { range: "7d", label: "7D" },
  { range: "30d", label: "30D" },
];

const THEME = {
  light: {
    line: "#257de0",
    fill: "rgba(37, 125, 224, 0.14)",
    text: "#5a5a5a",
    grid: "rgba(0, 0, 0, 0.06)",
  },
  dark: {
    line: "#338ced",
    fill: "rgba(51, 140, 237, 0.18)",
    text: "#9c9c9c",
    grid: "rgba(255, 255, 255, 0.07)",
  },
};

function useDarkMode(): boolean {
  const query = "(prefers-color-scheme: dark)";
  const [dark, setDark] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return dark;
}

// The chart labels its axis in UTC, so shift each point by the viewer's offset to show local time.
const TZ_OFFSET_SECS = -new Date().getTimezoneOffset() * 60;
const chartTime = (unixSecs: number) =>
  (unixSecs + TZ_OFFSET_SECS) as UTCTimestamp;

/**
 * A streaming chart of the DEX price (the oracle price fills in where no DEX price is known).
 * It loads the range's history up to now, then folds every tick from
 * the live stream into the same time grid: the newest bar moves with the price and a new bar
 * starts when its bucket ends.
 */
export function PriceChart({
  marketId,
  symbol,
  tick,
}: {
  marketId: string;
  symbol: string;
  tick: PriceTick;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Area"> | null>(null);
  // Where the live edge is: the bucket size and the last bar drawn.
  const edgeRef = useRef({ bucketSecs: 0, time: 0 });
  const [range, setRange] = useState<ChartRange>("1h");
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const dark = useDarkMode();
  const theme = dark ? THEME.dark : THEME.light;
  const key = `${marketId}:${range}`;

  // Create the chart once.
  useEffect(() => {
    const chart = createChart(containerRef.current!, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        attributionLogo: false,
      },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, timeVisible: true, rightOffset: 2 },
    });
    seriesRef.current = chart.addSeries(AreaSeries, {
      lineWidth: 2,
      priceLineVisible: false,
    });
    chartRef.current = chart;
    return () => {
      chart.remove();
      chartRef.current = null;
    };
  }, []);

  // Colours follow the colour scheme.
  useEffect(() => {
    chartRef.current?.applyOptions({
      layout: { textColor: theme.text },
      grid: {
        vertLines: { color: theme.grid },
        horzLines: { color: theme.grid },
      },
    });
    seriesRef.current?.applyOptions({
      lineColor: theme.line,
      topColor: theme.fill,
      bottomColor: "transparent",
    });
  }, [theme]);

  // Load the range's history up to now whenever the market or range changes.
  useEffect(() => {
    const ctrl = new AbortController();
    fetchHistory(marketId, range, ctrl.signal)
      .then(({ bucketSecs, points }) => {
        if (ctrl.signal.aborted) return;
        seriesRef.current?.setData(
          points.map((p) => ({
            time: chartTime(p.time),
            value: p.dex ?? p.value,
          }))
        );
        edgeRef.current = {
          bucketSecs,
          time: points[points.length - 1]?.time ?? 0,
        };
        chartRef.current?.applyOptions({
          timeScale: { secondsVisible: bucketSecs < 60 },
        });
        chartRef.current?.timeScale().fitContent();
        setLoadedKey(key);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailedKey(key);
      });
    return () => ctrl.abort();
  }, [marketId, range, key]);

  // Fold each streamed tick into the bar for its bucket.
  const loaded = loadedKey === key;
  useEffect(() => {
    const edge = edgeRef.current;
    if (!loaded || edge.bucketSecs === 0) return;
    const bucket = Math.floor(tick.time / edge.bucketSecs) * edge.bucketSecs;
    if (bucket < edge.time) return;
    seriesRef.current?.update({
      time: chartTime(bucket),
      value: tick.dexPriceUsd > 0 ? tick.dexPriceUsd : tick.rwaUsd,
    });
    edge.time = bucket;
  }, [tick, loaded]);

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted">{symbol} DEX price, live</p>
        <div className="flex gap-1" role="group" aria-label="Chart range">
          {RANGES.map((r) => (
            <button
              key={r.range}
              type="button"
              onClick={() => setRange(r.range)}
              aria-pressed={range === r.range}
              className={`rounded-md px-2.5 py-1 font-mono text-xs transition cursor-pointer ${
                range === r.range
                  ? "bg-foreground text-background"
                  : "text-muted hover:bg-cream"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={containerRef}
          className={`absolute inset-0 ${loaded ? "" : "opacity-30"}`}
        />
        {!loaded && (
          <div className="absolute inset-0 flex items-center justify-center text-sm text-muted">
            {failedKey === key
              ? "Price history is unavailable right now."
              : "Loading price history…"}
          </div>
        )}
      </div>
    </div>
  );
}
