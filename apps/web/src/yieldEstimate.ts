import type { Market } from "./api";

type EarnTranche = "senior" | "mezz";

/** Annualize the same gross flows as the Yield tab at fixed balances.
 * A positive change mints at NAV, a negative one redeems. Ignore execution
 * costs and subsequent keeper rebalances.
 */
export function estimateYield(
  market: Market,
  tranche: EarnTranche,
  ratePct: number,
  heldUsd: number,
  delta: number
) {
  const { shortPool, longPool, tranches, yieldBreakdown } = market;
  const positionUsd = Math.max(0, heldUsd + delta);
  const senior = tranche === "senior";
  const claims = senior
    ? longPool.seniorLiabilityUsd
    : shortPool.mezzLiabilityUsd;
  const vault = shortPool.vaultUsd + (senior ? 0 : delta);
  const impaired = senior
    ? longPool.tvlUsd < claims
    : shortPool.vaultUsd - shortPool.rwaDebtUsd < claims;

  if (
    !yieldBreakdown ||
    impaired ||
    claims + delta <= 0 ||
    vault < 0 ||
    tranches[tranche].navUsd <= 0 ||
    ratePct < 0
  )
    return null;

  // Senior redemptions use idle cash first. Only stock-financed claims earn fees.
  const idleAfter = Math.max(0, longPool.usdcBuffer + Math.min(0, delta));
  const financed = Math.max(0, claims + delta - idleAfter);
  const fee =
    senior && longPool.tvlUsd > claims
      ? (financed * tranches.senior.feeAprPct) / 100
      : 0;
  const carry =
    senior && !shortPool.rwaDebt
      ? 0
      : vault * (ratePct / 100) * (tranches[tranche].carrySharePct / 100);
  const rate = (fee + carry) / (claims + delta);
  if (!Number.isFinite(rate) || !Number.isFinite(positionUsd)) return null;
  return { aprPct: rate * 100, positionUsd, annualUsd: rate * positionUsd };
}
