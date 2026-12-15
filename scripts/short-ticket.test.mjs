import assert from "node:assert/strict";
import test from "node:test";
import { averageCost } from "../apps/api/src/positionCost.ts";
import {
  applyOpenShort,
  createInitialMarketFromLiveData,
  shortCapacityUsd,
  PRICE_SCALE as S,
} from "../apps/api/src/engine.ts";
import { positionStats, shortExposure, shortRoom } from "../apps/web/src/trading.ts";

function pool() {
  return createInitialMarketFromLiveData({
    seed: { longRwa: 100n*S, shortBorrowRwa: 40n*S, deskRwaReserve: 500n*S, deskUsdcReserve: 500000n*S },
    rwaMint: "test", rwaDecimals: 8, rwaPriceE6: 124123456n, usdyPriceE6: S,
    dexPriceE6: 124123456n, dexImpactBps: 10n, dexQuoteLive: true, usdySwapSlipBps: 10,
    ewmaVarE12: 289000000n, nowSec: 1n,
  });
}

test("inventory, debt and desk limits constrain new short margin at target leverage", () => {
  for (const patch of [{}, {maxShortDebtUsd: 5000n*S}, {deskUsdcReserve: 200n*S}]) {
    const m = { ...pool(), ...patch };
    const room = shortCapacityUsd(m);
    assert(room > 0n);
    assert.throws(() => applyOpenShort({...m}, room + 1n), /cap|liquidity/);
    const displayed = shortRoom({shortPool: {shortCapacityUsd: Number(room)/1e6}});
    assert(BigInt(Math.round(displayed * 1e6)) <= room);
    applyOpenShort(m, room);
    assert(shortCapacityUsd(m) < 10000n);
  }
  assert.equal(shortCapacityUsd({...pool(), deskUsdcReserve: 0n}), 0n);
});

test("weighted entry survives partial sales and unknown history stays unavailable", () => {
  const fills = [
    { before: 12n, after: 9n, spent: -120n },
    { before: 6n, after: 12n, spent: 120n },
    { before: 0n, after: 6n, spent: 60n },
  ];
  assert.equal(averageCost(9n, fills), 135n);
  assert.equal(averageCost(9n, fills.slice(0,2)), null);
  assert.equal(averageCost(8n, fills), null);
  assert.equal(averageCost(1n,[{before:0n,after:1n,spent:0n}]), null);
  assert.deepEqual(positionStats({costUsd:135,shares:9,valueUsd:148.5}), {entry:15,pnl:13.5,pct:10});
  assert.equal(positionStats({costUsd:null,shares:9,valueUsd:148.5}), null);
});

test("existing and projected exposures reflect pooled debt, not target times position", () => {
  const m = {shortPool:{shortSupply:1000,rwaDebtUsd:2000},tranches:{short:{navUsd:2,targetLeverage:1.5}}};
  assert.equal(shortExposure(m,500,"buy",0),1000);
  assert.equal(shortExposure(m,500,"sell",125),750);
  assert.equal(shortExposure(m,500,"buy",500),1650);
  assert.equal(shortExposure(m,500,"sell",500),0);
});
