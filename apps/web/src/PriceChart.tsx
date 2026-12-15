import { useCallback, useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type SeriesType,
  type UTCTimestamp,
} from "lightweight-charts";
import {
  fetchCandles,
  type Candle,
  type ChartRange,
  type PriceTick,
} from "./api";
import { price, signedPct } from "./format";
import type { Theme } from "./hooks";
import {
  INDICATORS,
  bollinger,
  ema,
  macd,
  rsi,
  sma,
  type IndicatorId,
} from "./indicators";

const RANGES: { range: ChartRange; label: string }[] = [
  { range: "1h", label: "1H" },
  { range: "1d", label: "1D" },
  { range: "7d", label: "7D" },
  { range: "30d", label: "30D" },
];

const CANDLE_LABEL: Record<ChartRange, string> = {
  "1h": "1m",
  "1d": "15m",
  "7d": "1h",
  "30d": "4h",
};

const PALETTE = {
  light: {
    text: "#636b78",
    grid: "#f0f2f5",
    border: "#e3e6eb",
    crosshair: "#9aa3b0",
    label: "#3b4350",
    up: "#08875d",
    down: "#d4343f",
    sma: "#1c64d8",
    ema: "#8b3fd9",
    bb: "#0e8a94",
    rsi: "#8b3fd9",
    macd: "#1c64d8",
    signal: "#b86a00",
    guide: "#c3c9d2",
  },
  dark: {
    text: "#7d8696",
    grid: "#131820",
    border: "#1b2029",
    crosshair: "#3a4250",
    label: "#262c36",
    up: "#1fc48d",
    down: "#f2525c",
    sma: "#4ea1ff",
    ema: "#b07cff",
    bb: "#2bb3be",
    rsi: "#b07cff",
    macd: "#4ea1ff",
    signal: "#f0a43a",
    guide: "#3a4250",
  },
};

const STORAGE_KEY = "hugetail.indicators";

function loadIndicators(): IndicatorId[] {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (Array.isArray(saved)) {
      return INDICATORS.map((i) => i.id).filter((id) => saved.includes(id));
    }
  } catch {
    // Fall through to the default.
  }
  return [];
}

// The chart labels its axis in UTC, so shift points by the viewer's offset to show local time.
// One offset is used for the whole chart: per-point offsets would make times repeat or run
// backwards across a daylight-saving change, which the chart rejects.
const TZ_OFFSET_SECS = -new Date().getTimezoneOffset() * 60;
const chartTime = (unixSecs: number) =>
  (unixSecs + TZ_OFFSET_SECS) as UTCTimestamp;

const tickValue = (t: PriceTick) => t.rwaUsd;

type Point = { time: UTCTimestamp; value?: number; color?: string };
const line = (
  candles: Candle[],
  values: (number | null | undefined)[]
): Point[] =>
  candles.map((c, i) => {
    const v = values[i];
    return v === null || v === undefined
      ? { time: chartTime(c.time) }
      : { time: chartTime(c.time), value: v };
  });

/** Formats an indicator value at a candle, or a dash where it has no value yet. */
type Readouts = Partial<Record<IndicatorId, (index: number) => string>>;
const fmt = (v: number | null | undefined, digits?: number) =>
  v === null || v === undefined
    ? "—"
    : digits === undefined
      ? price(v)
      : v.toFixed(digits);

interface LegendState {
  candle: Candle;
  values: Partial<Record<IndicatorId, string>>;
}

/** The legend for the candle at `index`: its prices and every indicator's value there. */
function legendAt(
  candles: Candle[],
  readouts: Readouts,
  index: number
): LegendState | null {
  const candle = candles[index];
  if (!candle) return null;
  const values: LegendState["values"] = {};
  for (const [id, read] of Object.entries(readouts)) {
    values[id as IndicatorId] = read(index);
  }
  return { candle: { ...candle }, values };
}

/**
 * Candlestick chart of the market price (CoinGecko) with optional indicators: overlays on the price
 * pane, oscillators in panes of their own. It loads the range's candles, then folds every
 * tick from the live stream into the newest candle, starting a new one when its period ends.
 */
export function PriceChart({
  marketId,
  tick,
  theme,
}: {
  marketId: string;
  tick: PriceTick;
  theme: Theme;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const indicatorSeries = useRef<
    { id: IndicatorId; series: ISeriesApi<SeriesType>[] }[]
  >([]);
  const candlesRef = useRef<Candle[]>([]);
  const readoutsRef = useRef<Readouts>({});
  const candleSecsRef = useRef(0);
  const menuRef = useRef<HTMLDivElement>(null);

  const [range, setRange] = useState<ChartRange>("1d");
  const [enabled, setEnabled] = useState<IndicatorId[]>(loadIndicators);
  const [menuOpen, setMenuOpen] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  // What the legend shows: the hovered candle, else the latest one.
  const [hover, setHover] = useState<LegendState | null>(null);
  const [latest, setLatest] = useState<LegendState | null>(null);
  const key = `${marketId}:${range}`;
  const colours = PALETTE[theme];

  /** Recomputes every enabled indicator from the candles, redraws it and keeps its readout. */
  const drawIndicators = useCallback(() => {
    const candles = candlesRef.current;
    const closes = candles.map((c) => c.close);
    const readouts: Readouts = {};
    for (const { id, series } of indicatorSeries.current) {
      switch (id) {
        case "sma": {
          const v = sma(closes, 20);
          series[0]!.setData(line(candles, v));
          readouts.sma = (i) => fmt(v[i]);
          break;
        }
        case "ema": {
          const v = ema(closes, 50);
          series[0]!.setData(line(candles, v));
          readouts.ema = (i) => fmt(v[i]);
          break;
        }
        case "bb": {
          const b = bollinger(closes, 20, 2);
          series[0]!.setData(
            line(
              candles,
              b.map((x) => x.upper)
            )
          );
          series[1]!.setData(
            line(
              candles,
              b.map((x) => x.mid)
            )
          );
          series[2]!.setData(
            line(
              candles,
              b.map((x) => x.lower)
            )
          );
          readouts.bb = (i) =>
            `${fmt(b[i]?.upper)} / ${fmt(b[i]?.mid)} / ${fmt(b[i]?.lower)}`;
          break;
        }
        case "rsi": {
          const v = rsi(closes, 14);
          series[0]!.setData(line(candles, v));
          readouts.rsi = (i) => fmt(v[i], 2);
          break;
        }
        case "macd": {
          const m = macd(closes, 12, 26, 9);
          const p = PALETTE[theme];
          series[0]!.setData(
            candles.map((c, i) => {
              const h = m[i]!.hist;
              return h === null
                ? { time: chartTime(c.time) }
                : {
                    time: chartTime(c.time),
                    value: h,
                    color: h >= 0 ? `${p.up}99` : `${p.down}99`,
                  };
            })
          );
          series[1]!.setData(
            line(
              candles,
              m.map((x) => x.macd)
            )
          );
          series[2]!.setData(
            line(
              candles,
              m.map((x) => x.signal)
            )
          );
          readouts.macd = (i) =>
            `${fmt(m[i]?.macd, 3)} / ${fmt(m[i]?.signal, 3)} / ${fmt(m[i]?.hist, 3)}`;
          break;
        }
      }
    }
    readoutsRef.current = readouts;
  }, [theme]);

  // Create the chart once.
  useEffect(() => {
    const chart = createChart(containerRef.current!, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        fontFamily:
          '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
        fontSize: 11,
        attributionLogo: false,
        panes: { separatorColor: "transparent", enableResize: true },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { scaleMargins: { top: 0.1, bottom: 0.08 } },
      timeScale: {
        timeVisible: true,
        rightOffset: 5,
        minBarSpacing: 2,
        // No empty space before the first candle when the user scrolls.
        fixLeftEdge: true,
      },
    });
    const candles = chart.addSeries(CandlestickSeries, {
      borderVisible: false,
      priceLineStyle: LineStyle.Dotted,
    });
    chart.subscribeCrosshairMove((param) => {
      const i = param.time
        ? candlesRef.current.findIndex((c) => chartTime(c.time) === param.time)
        : -1;
      setHover(legendAt(candlesRef.current, readoutsRef.current, i));
    });
    chartRef.current = chart;
    candleRef.current = candles;
    // fitContent runs once when candles load. When the chart gets wider later (a window resize,
    // browser zoom, or a web font that loads late), fit again so no empty space opens on the left.
    let lastWidth = containerRef.current!.clientWidth;
    let frame = 0;
    const resize = new ResizeObserver(([entry]) => {
      const width = Math.round(entry!.contentRect.width);
      if (width === lastWidth) return;
      lastWidth = width;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => chart.timeScale().fitContent());
    });
    resize.observe(containerRef.current!);
    return () => {
      resize.disconnect();
      cancelAnimationFrame(frame);
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
      indicatorSeries.current = [];
    };
  }, []);

  // Colours follow the theme.
  useEffect(() => {
    const p = colours;
    chartRef.current?.applyOptions({
      layout: {
        textColor: p.text,
        panes: { separatorColor: p.border, separatorHoverColor: p.guide },
      },
      grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
      crosshair: {
        vertLine: {
          color: p.crosshair,
          style: LineStyle.Dashed,
          labelBackgroundColor: p.label,
        },
        horzLine: {
          color: p.crosshair,
          style: LineStyle.Dashed,
          labelBackgroundColor: p.label,
        },
      },
      rightPriceScale: { borderColor: p.border },
      timeScale: { borderColor: p.border },
    });
    candleRef.current?.applyOptions({
      upColor: p.up,
      downColor: p.down,
      wickUpColor: p.up,
      wickDownColor: p.down,
    });
  }, [colours]);

  // (Re)build the indicator series and panes when the selection or theme changes.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const { series } of indicatorSeries.current) {
      for (const s of series) chart.removeSeries(s);
    }
    indicatorSeries.current = [];
    while (chart.panes().length > 1) chart.removePane(chart.panes().length - 1);

    const p = colours;
    const lineOpts = (color: string, extra: object = {}) => ({
      color,
      lineWidth: 1 as const,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      ...extra,
    });
    let pane = 0;
    for (const id of enabled) {
      let series: ISeriesApi<SeriesType>[] = [];
      switch (id) {
        case "sma":
          series = [
            chart.addSeries(LineSeries, lineOpts(p.sma, { lineWidth: 2 })),
          ];
          break;
        case "ema":
          series = [
            chart.addSeries(LineSeries, lineOpts(p.ema, { lineWidth: 2 })),
          ];
          break;
        case "bb":
          series = [
            chart.addSeries(LineSeries, lineOpts(p.bb)),
            chart.addSeries(
              LineSeries,
              lineOpts(p.bb, { lineStyle: LineStyle.Dotted })
            ),
            chart.addSeries(LineSeries, lineOpts(p.bb)),
          ];
          break;
        case "rsi": {
          pane += 1;
          const s = chart.addSeries(
            LineSeries,
            lineOpts(p.rsi, {
              lastValueVisible: true,
              // RSI is bounded, so pin the pane to 0–100 to keep the 70/30 guides in view.
              autoscaleInfoProvider: () => ({
                priceRange: { minValue: 0, maxValue: 100 },
              }),
            }),
            pane
          );
          for (const level of [70, 30]) {
            s.createPriceLine({
              price: level,
              color: p.guide,
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: false,
            });
          }
          series = [s];
          break;
        }
        case "macd":
          pane += 1;
          series = [
            chart.addSeries(
              HistogramSeries,
              { priceLineVisible: false, lastValueVisible: false },
              pane
            ),
            chart.addSeries(LineSeries, lineOpts(p.macd), pane),
            chart.addSeries(LineSeries, lineOpts(p.signal), pane),
          ];
          break;
      }
      indicatorSeries.current.push({ id, series });
    }
    const panes = chart.panes();
    panes[0]?.setStretchFactor(3);
    for (const extra of panes.slice(1)) extra.setStretchFactor(1);
    drawIndicators();
    setLatest(
      legendAt(
        candlesRef.current,
        readoutsRef.current,
        candlesRef.current.length - 1
      )
    );

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(enabled));
    } catch {
      // Not remembered in private mode.
    }
  }, [enabled, colours, drawIndicators]);

  // Load the range's candles whenever the market or range changes.
  useEffect(() => {
    const ctrl = new AbortController();
    fetchCandles(marketId, range, ctrl.signal)
      .then(({ candleSecs, candles }) => {
        if (ctrl.signal.aborted) return;
        candlesRef.current = candles.map((c) => ({ ...c }));
        candleSecsRef.current = candleSecs;
        candleRef.current?.setData(
          candles.map((c) => ({
            time: chartTime(c.time),
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
          }))
        );
        drawIndicators();
        chartRef.current?.applyOptions({
          timeScale: { secondsVisible: false },
        });
        chartRef.current?.timeScale().fitContent();
        setLatest(
          legendAt(
            candlesRef.current,
            readoutsRef.current,
            candlesRef.current.length - 1
          )
        );
        setLoadedKey(key);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setFailedKey(key);
      });
    return () => ctrl.abort();
  }, [marketId, range, key, drawIndicators]);

  // Fold each streamed tick into the candle for its period.
  const loaded = loadedKey === key;
  useEffect(() => {
    const candles = candlesRef.current;
    const secs = candleSecsRef.current;
    if (!loaded || secs === 0) return;
    const open = Math.floor(tick.time / secs) * secs;
    const value = tickValue(tick);
    const last = candles[candles.length - 1];
    if (last && open < last.time) return;
    if (last && open === last.time) {
      last.high = Math.max(last.high, value);
      last.low = Math.min(last.low, value);
      last.close = value;
    } else {
      // A new candle opens at the last close, so the candles join up.
      const o = last?.close ?? value;
      candles.push({
        time: open,
        open: o,
        high: Math.max(o, value),
        low: Math.min(o, value),
        close: value,
      });
    }
    const current = candles[candles.length - 1]!;
    candleRef.current?.update({
      time: chartTime(current.time),
      open: current.open,
      high: current.high,
      low: current.low,
      close: current.close,
    });
    drawIndicators();
    setLatest(legendAt(candles, readoutsRef.current, candles.length - 1));
  }, [tick, loaded, drawIndicators]);

  // Close the indicator menu on a click outside it or on Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const toggle = (id: IndicatorId) =>
    setEnabled((cur) =>
      INDICATORS.map((d) => d.id).filter((d) =>
        d === id ? !cur.includes(d) : cur.includes(d)
      )
    );

  const view = hover ?? latest;
  const shown = view?.candle ?? null;
  const change =
    shown && shown.open > 0
      ? ((shown.close - shown.open) / shown.open) * 100
      : null;
  const legendTone =
    shown && shown.close >= shown.open ? "text-up" : "text-down";

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b px-2">
        <div className="flex gap-px" role="group" aria-label="Chart range">
          {RANGES.map((r) => (
            <button
              key={r.range}
              type="button"
              onClick={() => setRange(r.range)}
              aria-pressed={range === r.range}
              className={`num h-6 px-2 text-[11px] transition-colors ${
                range === r.range
                  ? "bg-raised text-accent"
                  : "text-muted hover:bg-hover hover:text-dim"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
        <span className="mx-1 h-4 w-px bg-line" />
        <div ref={menuRef} className="relative">
          <button
            type="button"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((o) => !o)}
            className={`flex h-6 items-center gap-1.5 px-2 text-[11px] font-medium transition-colors hover:bg-hover ${
              menuOpen ? "bg-raised text-fg" : "text-dim"
            }`}
          >
            <span className="font-serif text-[13px] italic">ƒx</span>
            Indicators
            {enabled.length > 0 && (
              <span className="num rounded-sm bg-raised px-1 text-[10px] text-accent">
                {enabled.length}
              </span>
            )}
          </button>
          {menuOpen && (
            <div
              role="menu"
              className="absolute left-0 z-20 mt-1 w-56 border border-line-strong bg-panel p-1 text-xs shadow-xl shadow-black/10"
            >
              <p className="label px-2 py-1.5">Overlays</p>
              {INDICATORS.filter((i) => i.pane === "price").map((i) => (
                <IndicatorItem
                  key={i.id}
                  label={i.label}
                  checked={enabled.includes(i.id)}
                  swatch={colours[i.id]}
                  onToggle={() => toggle(i.id)}
                />
              ))}
              <p className="label mt-1 border-t px-2 pt-2 pb-1.5">
                Oscillators
              </p>
              {INDICATORS.filter((i) => i.pane === "own").map((i) => (
                <IndicatorItem
                  key={i.id}
                  label={i.label}
                  checked={enabled.includes(i.id)}
                  swatch={colours[i.id]}
                  onToggle={() => toggle(i.id)}
                />
              ))}
              {enabled.length > 0 && (
                <button
                  type="button"
                  onClick={() => setEnabled([])}
                  className="mt-1 block w-full border-t px-2 pt-2 pb-1 text-left text-muted hover:text-down"
                >
                  Remove all
                </button>
              )}
            </div>
          )}
        </div>
        <span className="num ml-auto text-[11px] text-muted">
          {CANDLE_LABEL[range]} candles
        </span>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={containerRef}
          className={`absolute inset-0 transition-opacity ${loaded ? "" : "opacity-30"}`}
        />
        {shown && loaded && (
          <div className="num pointer-events-none absolute top-1.5 left-2 z-10 flex flex-wrap gap-x-3 text-[11px]">
            {(["open", "high", "low", "close"] as const).map((k) => (
              <span key={k}>
                <span className="text-muted">{k[0]!.toUpperCase()} </span>
                <span className={legendTone}>{price(shown[k])}</span>
              </span>
            ))}
            {change !== null && (
              <span className={legendTone}>{signedPct(change)}</span>
            )}
            {enabled.length > 0 && (
              <span className="flex basis-full flex-wrap gap-x-3 pt-0.5">
                {enabled.map((id) => {
                  const def = INDICATORS.find((d) => d.id === id);
                  if (!def) return null;
                  return (
                    <span key={id} className="flex items-center gap-1">
                      <span
                        className="h-0.5 w-2.5"
                        style={{ backgroundColor: colours[id] }}
                      />
                      <span className="text-muted">{def.label}</span>
                      <span className="text-dim">
                        {view?.values[id] ?? "—"}
                      </span>
                    </span>
                  );
                })}
              </span>
            )}
          </div>
        )}
        {!loaded && (
          <div className="label absolute inset-0 flex items-center justify-center">
            {failedKey === key
              ? "Price history unavailable"
              : "Loading candles…"}
          </div>
        )}
      </div>
    </div>
  );
}

function IndicatorItem({
  label,
  checked,
  swatch,
  onToggle,
}: {
  label: string;
  checked: boolean;
  swatch: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      onClick={onToggle}
      className="flex w-full items-center gap-2 px-2 py-1.5 text-left transition-colors hover:bg-hover"
    >
      <span
        className={`flex h-3.5 w-3.5 items-center justify-center border text-[10px] leading-none ${
          checked ? "border-accent bg-accent text-panel" : "border-line-strong"
        }`}
      >
        {checked ? "✓" : ""}
      </span>
      <span className="flex-1">{label}</span>
      <span className="h-0.5 w-4" style={{ backgroundColor: swatch }} />
    </button>
  );
}
