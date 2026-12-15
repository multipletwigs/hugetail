import assert from "node:assert/strict";
import test from "node:test";
import { parseUsdyApy } from "../apps/api/src/usdyYield.ts";
import { estimateYield } from "../apps/web/src/yieldEstimate.ts";

const market = {
  shortPool: { vaultUsd: 7000, rwaDebt: 40, rwaDebtUsd: 4000, mezzLiabilityUsd: 1000 },
  longPool: { tvlUsd: 12000, seniorLiabilityUsd: 8000, usdcBuffer: 1000 },
  tranches: {
    mezz: { navUsd: 1, carrySharePct: 35 },
    senior: { navUsd: 1, carrySharePct: 50, feeAprPct: 6 },
  },
  yieldBreakdown: { financedUsd: 7000 },
};

test("reads USDY percentage points from the issuer and rejects unrelated or invalid data", () => {
  const html = String.raw`{\"assetData\":{\"symbol\":\"usdy\",\"priceUsd\":1.15,\"apy\":3.8499999999,\"tvlUsd\":{}}}`;
  assert.equal(parseUsdyApy(html), 3.85);
  assert.throws(() => parseUsdyApy(html.replace("usdy", "ousg")));
  assert.throws(() => parseUsdyApy(html.replace("3.8499999999", "null")));
  assert.throws(() => parseUsdyApy("APY 4%"));
});

test("Leveraged Earn splits collateral gains across all post-order claims", () => {
  const before = estimateYield(market, "mezz", 4, 500, 0);
  assert.equal(before.aprPct.toFixed(2), "9.80");
  assert.equal(before.annualUsd.toFixed(2), "49.00");
  const after = estimateYield(market, "mezz", 4, 500, 1000);
  assert.equal(after.aprPct.toFixed(2), "5.60");
  assert.equal(after.annualUsd.toFixed(2), "84.00");
  assert.equal(estimateYield(market, "mezz", 4, 500, -500).annualUsd, 0);
  assert.equal(estimateYield(market, "mezz", 0, 500, 0).annualUsd, 0);
});

test("Senior fees exclude idle cash and redemptions consume it first", () => {
  assert.equal(estimateYield(market, "senior", 4, 800, 0).annualUsd.toFixed(2), "56.00");
  assert.equal(estimateYield(market, "senior", 4, 1200, -1000).annualUsd.toFixed(2), "16.00");
});

test("no advertised rate with missing data or impaired backing", () => {
  assert.equal(estimateYield({ ...market, yieldBreakdown: null }, "mezz", 4, 0, 50), null);
  const shortPool = { ...market.shortPool, rwaDebtUsd: 6500 };
  assert.equal(estimateYield({ ...market, shortPool }, "mezz", 4, 500, 0), null);
});
