import { useEffect, useState } from "react";
import { fetchHistory } from "./api";

/**
 * Which way a value last moved, and a counter that changes on every move, to key a flash
 * animation so it replays on each tick.
 */
export function useTickDirection(value: number) {
  const [state, setState] = useState({
    value,
    dir: null as "up" | "down" | null,
    n: 0,
  });
  if (value !== state.value) {
    setState({
      value,
      dir: value > state.value ? "up" : "down",
      n: state.n + 1,
    });
  }
  return state;
}

/** The current time, refreshed every `intervalMs`. */
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const DAY_REFRESH_MS = 60_000;

/**
 * Each market's price over the last 24 hours (DEX where known, else oracle), for the change
 * figure and sparkline in the market strip. Refreshed every minute; the API caches history.
 */
export function useDaySeries(marketIds: string[]) {
  const [series, setSeries] = useState<Record<string, number[]>>({});
  const key = marketIds.join(",");

  useEffect(() => {
    const ids = key ? key.split(",") : [];
    const ctrl = new AbortController();
    const load = () =>
      Promise.all(
        ids.map((id) =>
          fetchHistory(id, "1d", ctrl.signal).then(
            (s) => [id, s.points.map((p) => p.dex ?? p.value)] as const,
            () => null
          )
        )
      ).then((rows) => {
        if (ctrl.signal.aborted) return;
        setSeries((prev) => {
          const next = { ...prev };
          for (const row of rows) if (row) next[row[0]] = [...row[1]];
          return next;
        });
      });
    void load();
    const timer = setInterval(load, DAY_REFRESH_MS);
    return () => {
      ctrl.abort();
      clearInterval(timer);
    };
  }, [key]);

  return series;
}

export type Theme = "light" | "dark";

/** The colour theme, saved across visits; index.html applies it before the first paint. */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light"
  );
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("hugetail.theme", theme);
    } catch {
      // Private mode: the theme just isn't remembered.
    }
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}
