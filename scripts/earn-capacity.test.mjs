import assert from "node:assert/strict";
import test from "node:test";
import {
  applyDepositMezz,
  applyOpenShort,
  applyWithdrawMezz,
  createInitialMarketFromLiveData,
  mezzDepositCapacityUsd,
  PRICE_SCALE as USD,
} from "../apps/api/src/engine.ts";
import { earnRoom } from "../apps/web/src/trading.ts";

function market() {
  return createInitialMarketFromLiveData({
    seed: { longRwa: 500n * USD, shortBorrowRwa: 100n * USD,
      deskRwaReserve: 500n * USD, deskUsdcReserve: 500_000n * USD },
    rwaMint: "test", rwaDecimals: 6, rwaPriceE6: 100n * USD, usdyPriceE6: USD,
    dexPriceE6: 100n * USD, dexImpactBps: 10n, dexQuoteLive: true,
    usdySwapSlipBps: 0, ewmaVarE12: 289_000_000n, nowSec: 1n,
  });
}

test("paper deposits follow short demand and share the same limit", () => {
  const m = market();
  assert.equal(mezzDepositCapacityUsd(m), 0n);
  assert.throws(() => applyDepositMezz(m, USD), /capacity/);
  applyOpenShort(m, 1_000n * USD);
  const room = mezzDepositCapacityUsd(m);
  assert(room > 0n);
  const before = { ...m };
  assert.throws(() => applyDepositMezz(m, room + 1n), /capacity/);
  assert.deepEqual(m, before);
  const minted = applyDepositMezz(m, room);
  assert.equal(mezzDepositCapacityUsd(m), 0n);
  assert.throws(() => applyDepositMezz(m, USD), /capacity/);
  applyWithdrawMezz(m, minted);
  assert.equal(mezzDepositCapacityUsd(m), room);
});

test("an overfunded, impaired or debt-free pool cannot take new capital", () => {
  const m = market();
  for (const debt of [90n, 160n, 0n]) {
    m.shortRwaDebt = debt * USD;
    assert.equal(mezzDepositCapacityUsd(m), 0n);
    assert.throws(() => applyDepositMezz(m, USD), /capacity/);
  }
});

test("admission never rounds the target or the selectable amount up", () => {
  const m = market();
  m.shortTargetCrBps = 18_000n;
  assert.equal(mezzDepositCapacityUsd(m), 500n * USD);
  m.shortUsdyShares += 1n;
  assert.equal(mezzDepositCapacityUsd(m), 500n * USD - 1n);
  assert.equal(earnRoom({ shortPool: { earnCapacityUsd: 499.999999 } }), 499.99);
  assert.equal(earnRoom({ shortPool: { earnCapacityUsd: 0.009999 } }), 0);
});
