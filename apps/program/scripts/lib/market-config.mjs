import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Loads the market definition passed as `--market <path>` (resolved against the current directory).
 * A market definition names the underlying RWA, its price feeds, the demo token symbols and the
 * seed balances; see `scripts/markets/` for the bundled ones.
 */
export async function loadMarketConfig(argv = process.argv) {
  const i = argv.indexOf("--market");
  const path = i >= 0 ? argv[i + 1] : undefined;
  if (!path) {
    throw new Error(
      "Missing --market <path to market config JSON> (e.g. scripts/markets/<name>.json)",
    );
  }
  const cfg = JSON.parse(await readFile(resolve(path), "utf8"));
  for (const key of ["symbol", "coingeckoId", "dex", "tokens", "seed"]) {
    if (cfg[key] === undefined) {
      throw new Error(`Market config ${path} is missing "${key}"`);
    }
  }
  return cfg;
}
