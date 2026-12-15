// Compare trade counts and post-check leverage with different rebalance thresholds.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  applyLongRebalance,
  createInitialMarketFromLiveData,
  longTotalRwa,
  longTvlUsd,
  PRICE_SCALE,
  rwaToUsd,
  seniorLiabilityUsd,
  SHORT_LOWER_LEV_MULT_PCT,
  SHORT_UPPER_LEV_MULT_PCT,
} from "../apps/api/src/engine.ts";
import apple from "../apps/program/scripts/markets/aaplx.json" with { type: "json" };
import nvidia from "../apps/program/scripts/markets/nvdax.json" with { type: "json" };

const from = "2026-01-01";
const to = "2026-12-01";
const day = 86_400_000;
const units = (value) => BigInt(Math.round(value * Number(PRICE_SCALE)));

async function dailyPrices(id) {
  const key = process.env.COINGECKO_API_KEY?.trim();
  const host = key ? "pro-api.coingecko.com" : "api.coingecko.com";
  const query = new URLSearchParams({ vs_currency: "usd", from, to });
  const url = `https://${host}/api/v3/coins/${id}/market_chart/range?${query}`;
  const response = await fetch(url, {
    headers: key ? { "x-cg-pro-api-key": key } : {},
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok)
    throw Error(
      `${id} history HTTP ${response.status}. Check Coingecko access for ${from} to ${to}.`,
    );
  const { prices } = await response.json();
  const start = Date.parse(from);
  const end = Date.parse(to);
  const daily = prices.filter(([time]) => time >= start && time < end);
  assert.equal(
    daily.length,
    (end - start) / day,
    `Incomplete daily history for ${id}`,
  );
  return daily.map(([time, price], i) => {
    assert.equal(
      time,
      start + i * day,
      `Missing or duplicate UTC day for ${id}`,
    );
    assert(Number.isFinite(price) && price > 0);
    return units(price);
  });
}

// Long uses the paper engine, with no shares lent out. Purchases require existing cash.
function replayLong(config, prices, tight) {
  const m = createInitialMarketFromLiveData({
    seed: {
      longRwa: units(config.seed.longRwa),
      shortBorrowRwa: 0n,
      deskRwaReserve: units(config.seed.deskRwaReserve),
      deskUsdcReserve: units(config.seed.deskUsdcReserve),
    },
    rwaMint: config.dex.mint,
    rwaDecimals: config.dex.decimals,
    rwaPriceE6: prices[0],
    dexPriceE6: prices[0],
    usdyPriceE6: PRICE_SCALE,
    dexImpactBps: 0n,
    dexQuoteLive: true,
    usdySwapSlipBps: 0,
    ewmaVarE12: 0n,
    nowSec: 0n,
  });
  if (tight) {
    m.lowerCrBps = 14_550n;
    m.upperCrBps = 15_560n;
  }
  let peak = 3;
  for (const price of prices.slice(1)) {
    m.oraclePriceE6 = m.dexPriceE6 = price;
    applyLongRebalance(m);
    const equity = longTvlUsd(m) - seniorLiabilityUsd(m);
    assert(equity > 0n, "Long equity exhausted");
    peak = Math.max(
      peak,
      Number(rwaToUsd(longTotalRwa(m), price)) / Number(equity),
    );
  }
  return { trades: Number(m.rebalanceCount), peak: peak.toFixed(2) };
}

// Keep Short's target fixed at 2× to isolate the band. Unlimited fills at the daily mark.
// Net cash excludes the unchanged Leveraged Earn claim. Each trade preserves equity.
function replayShort(prices, tight) {
  const [lower, upper] = tight
    ? [72n, 125n]
    : [SHORT_LOWER_LEV_MULT_PCT, SHORT_UPPER_LEV_MULT_PCT];
  const target = 2;
  const usd = (value) => Number(value) / Number(PRICE_SCALE);
  const startingEquity = 100;
  let cash = startingEquity * (1 + target);
  let shares = (startingEquity * target) / usd(prices[0]);
  let trades = 0;
  let peak = target;
  for (const price of prices.slice(1).map(usd)) {
    const debt = shares * price;
    const equity = cash - debt;
    assert(equity > 0, "Short equity exhausted");
    const leverage = debt / equity;
    if (
      leverage < (target * Number(lower)) / 100 ||
      leverage > (target * Number(upper)) / 100
    ) {
      shares = (target * equity) / price;
      cash = equity + target * equity;
      trades++;
    }
    peak = Math.max(peak, (shares * price) / equity);
  }
  return { trades, peak: peak.toFixed(2) };
}

if (existsSync(".env")) process.loadEnvFile(".env");
console.log(
  `Daily UTC marks from ${from} to ${to} (exclusive). Powered by Coingecko API https://www.coingecko.com/en/api`,
);
const rows = [];
for (const market of [apple, nvidia]) {
  const prices = await dailyPrices(market.coingeckoId);
  for (const tight of [true, false]) {
    const band = tight ? "tighter" : "default";
    rows.push({
      market: market.symbol,
      pool: "Long",
      band,
      ...replayLong(market, prices, tight),
    });
    rows.push({
      market: market.symbol,
      pool: "Short",
      band,
      ...replayShort(prices, tight),
    });
  }
}
console.table(rows);
