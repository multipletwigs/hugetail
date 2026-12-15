export const PRICE_SCALE = 1_000_000n
export const VAR_SCALE = 1_000_000_000_000n
export const BPS_SCALE = 10_000n
export const SECONDS_PER_YEAR = 31_536_000n
export const SECONDS_PER_DAY = 86_400n
export const MAX_ACCRUAL_ELAPSED_SECS = 7n * 86_400n
export const DEX_STRESS_IMPACT_BPS = 200n
export const SHORT_LOWER_LEV_MULT_PCT = 65n
export const SHORT_UPPER_LEV_MULT_PCT = 135n
export const MAX_SINGLE_DEPOSIT_USD = 10_000n * PRICE_SCALE
export const MAX_LONG_POOL_TVL_USD = 100_000n * PRICE_SCALE
export const MAX_SHORT_DEBT_USD = 35_000n * PRICE_SCALE

export interface MarketState {
  oraclePriceE6: bigint
  usdyPriceE6: bigint
  lastAccruedUsdyPriceE6: bigint
  dexPriceE6: bigint
  dexImpactBps: bigint
  oracleUpdatedTs: bigint
  oracleUpdatedSlot: bigint
  maxStalenessSlots: bigint
  priceUpdateCount: bigint
  ewmaVarE12: bigint

  targetCrBps: bigint
  lowerCrBps: bigint
  upperCrBps: bigint
  shortTargetCrBps: bigint
  shortLowerCrBps: bigint
  shortUpperCrBps: bigint
  shortBorrowCapBps: bigint
  longLeverageFeeBps: bigint
  carryRateBps: bigint
  mezzYieldBps: bigint
  internalSettleFeeBps: bigint
  maxOracleDevBps: bigint
  circuitBreakerCrBps: bigint

  maxLongTvlUsd: bigint
  maxShortDebtUsd: bigint
  maxSingleDepositUsd: bigint

  longRwaSpot: bigint
  longRwaLent: bigint
  longUsdcBuffer: bigint
  seniorSupply: bigint
  seniorIndexE6: bigint
  longJuniorSupply: bigint

  shortUsdyShares: bigint
  shortRwaDebt: bigint
  shortMezzSupply: bigint
  mezzIndexE6: bigint
  shortJuniorSupply: bigint

  deskRwaReserve: bigint
  deskUsdcReserve: bigint

  rebalanceCount: bigint
  internalSettleCount: bigint
  recallCount: bigint
  accruedCarryUsdc: bigint
  lastCarryTs: bigint

  authority: string
  keeper: string
  rwaMint: string
  usdcMint: string
  seniorMint: string
  longMint: string
  shortMint: string
  /** The system program address until trading is enabled on-chain. */
  mezzMint: string

  bump: number
  paused: number
  dexQuoteLive: number
  usdySwapSlipBps: number
  /** Decimals of the RWA mint, recorded by the program when the market is created. */
  rwaDecimals: number
}

export type LongRebalancePlan =
  | { kind: "none" }
  | { kind: "sell_rwa_for_usdc"; rwaAmount: bigint; usdcAmount: bigint }
  | { kind: "buy_rwa_with_usdc"; usdcAmount: bigint; rwaAmount: bigint }

export type ShortRebalancePlan =
  | { kind: "none" }
  | { kind: "buy_rwa_to_cover"; usdySharesSpent: bigint; usdcValue: bigint; rwaAmount: bigint }
  | {
      kind: "internal_usdc_settle"
      rwaDebtRepaid: bigint
      usdySharesSpent: bigint
      usdcToLongBuffer: bigint
      feeToLongPool: bigint
    }
  | { kind: "borrow_and_sell_to_relever"; rwaAmount: bigint; usdcValue: bigint; usdySharesMinted: bigint }

function isqrt(n: bigint): bigint {
  if (n < 2n) return n
  let x0 = n >> 1n
  let x1 = (x0 + n / x0) >> 1n
  while (x1 < x0) {
    x0 = x1
    x1 = (x0 + n / x0) >> 1n
  }
  return x0
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b
}

export function rwaToUsd(rwaAmount: bigint, priceE6: bigint): bigint {
  return (rwaAmount * priceE6) / PRICE_SCALE
}

export function usdToRwa(usdAmount: bigint, priceE6: bigint): bigint {
  if (priceE6 <= 0n) throw new Error("Invalid price")
  return (usdAmount * PRICE_SCALE) / priceE6
}

export function shortVaultUsd(m: MarketState): bigint {
  return rwaToUsd(m.shortUsdyShares, m.usdyPriceE6)
}

export function usdySharesForUsdcOut(usdcOut: bigint, usdyPriceE6: bigint, slipBps: number): bigint {
  const gross = (usdcOut * (BPS_SCALE + BigInt(slipBps))) / BPS_SCALE
  return usdToRwa(gross, usdyPriceE6)
}

export function usdySharesForUsdcIn(usdcIn: bigint, usdyPriceE6: bigint, slipBps: number): bigint {
  const net = (usdcIn * (BPS_SCALE - BigInt(slipBps))) / BPS_SCALE
  return usdToRwa(net, usdyPriceE6)
}

export function mezzNavE6(m: MarketState): bigint {
  if (m.shortMezzSupply === 0n) return m.mezzIndexE6 > PRICE_SCALE ? m.mezzIndexE6 : PRICE_SCALE
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const vaultUsd = shortVaultUsd(m)
  const totalEq = vaultUsd > debtUsd ? vaultUsd - debtUsd : 0n
  const eqPerShare = (totalEq * PRICE_SCALE) / m.shortMezzSupply
  return minBigInt(m.mezzIndexE6, eqPerShare)
}

export function seniorLiabilityUsd(m: MarketState): bigint {
  return rwaToUsd(m.seniorSupply, m.seniorIndexE6)
}

export function seniorNavE6(m: MarketState): bigint {
  if (m.seniorSupply === 0n) return m.seniorIndexE6 > PRICE_SCALE ? m.seniorIndexE6 : PRICE_SCALE
  const tvl = longTvlUsd(m)
  const tvlPerShare = (tvl * PRICE_SCALE) / m.seniorSupply
  return minBigInt(m.seniorIndexE6, tvlPerShare)
}

export function mezzLiabilityUsd(m: MarketState): bigint {
  return rwaToUsd(m.shortMezzSupply, m.mezzIndexE6)
}

export function oracleDexDivergenceBps(m: MarketState): bigint {
  if (m.dexPriceE6 <= 0n) return 0n
  const diff = m.oraclePriceE6 > m.dexPriceE6 ? m.oraclePriceE6 - m.dexPriceE6 : m.dexPriceE6 - m.oraclePriceE6
  return (diff * BPS_SCALE) / m.dexPriceE6
}

export function effectiveInternalSettleFeeBps(m: MarketState): bigint {
  return minBigInt(maxBigInt(m.internalSettleFeeBps, m.dexImpactBps), 500n)
}

export function updateEwmaVar(
  prevVarE12: bigint,
  prevPriceE6: bigint,
  newPriceE6: bigint,
  elapsedSecs: bigint
): bigint {
  if (prevPriceE6 <= 0n || newPriceE6 <= 0n || elapsedSecs <= 0n) return prevVarE12
  const diff = prevPriceE6 > newPriceE6 ? prevPriceE6 - newPriceE6 : newPriceE6 - prevPriceE6
  if (diff === 0n && elapsedSecs < 60n) return prevVarE12
  const relE6 = (diff * PRICE_SCALE) / prevPriceE6
  const r2E12 = minBigInt(relE6 * relE6, VAR_SCALE / 4n)
  const dt = minBigInt(elapsedSecs > 3600n ? elapsedSecs : 3600n, SECONDS_PER_DAY * 7n)
  const dailyR2 = minBigInt((r2E12 * SECONDS_PER_DAY) / dt, VAR_SCALE / 2n)
  const rawAlpha = (elapsedSecs * 800n) / SECONDS_PER_DAY
  const alphaBps = rawAlpha < 1n ? 1n : rawAlpha > 800n ? 800n : rawAlpha
  const updated = (prevVarE12 * (10_000n - alphaBps) + dailyR2 * alphaBps) / 10_000n
  if (updated < 25_000_000n) return 25_000_000n
  if (updated > 9_000_000_000n) return 9_000_000_000n
  return updated
}

export function estimatedAnnVolBps(ewmaVarE12: bigint): bigint {
  const volE6 = isqrt(ewmaVarE12 * 252n)
  const bps = volE6 / 100n
  return bps > 800n ? bps : 800n
}

export function targetShortLeverageBps(ewmaVarE12: bigint): bigint {
  const volBps = estimatedAnnVolBps(ewmaVarE12)
  const raw = 52_000_000n / volBps
  if (raw < 15_000n) return 15_000n
  if (raw > 25_000n) return 25_000n
  return raw
}

export function createInitialMarketFromLiveData(args: {
  /** Opening balances in raw 6-decimal units. */
  seed: {
    longRwa: bigint
    shortBorrowRwa: bigint
    deskRwaReserve: bigint
    deskUsdcReserve: bigint
  }
  rwaMint: string
  rwaDecimals: number
  rwaPriceE6: bigint
  usdyPriceE6: bigint
  dexPriceE6: bigint
  dexImpactBps: bigint
  dexQuoteLive: boolean
  usdySwapSlipBps: number
  maxLongTvlUsd?: bigint
  maxShortDebtUsd?: bigint
  maxSingleDepositUsd?: bigint
  ewmaVarE12: bigint
  nowSec: bigint
}): MarketState {
  // Long Pool at 150% CR -> 2/3 Senior htUSD, 1/3 Long Junior
  const totalLongRwa = args.seed.longRwa
  const totalLongUsd = rwaToUsd(totalLongRwa, args.rwaPriceE6)
  const seniorSupply = (totalLongUsd * 2n) / 3n
  const longJuniorSupply = totalLongUsd - seniorSupply

  // Short Mirror Pool: RWA borrowed internally, 175% Pool CR -> 25% Leveraged Earn + 50% Short Junior = 2.0x Short!
  const shortBorrowRwa = args.seed.shortBorrowRwa
  const shortDebtUsd = rwaToUsd(shortBorrowRwa, args.rwaPriceE6)
  const shortCushionUsd = (shortDebtUsd * 3n) / 4n // 75% cushion
  const shortMezzSupply = shortCushionUsd / 3n // 25% of debt
  const shortJuniorSupply = shortCushionUsd - shortMezzSupply // 50% of debt -> 2.0x!
  const shortUsdyShares = usdToRwa(shortCushionUsd + shortDebtUsd, args.usdyPriceE6)

  return {
    oraclePriceE6: args.rwaPriceE6,
    usdyPriceE6: args.usdyPriceE6,
    lastAccruedUsdyPriceE6: args.usdyPriceE6,
    dexPriceE6: args.dexQuoteLive ? args.dexPriceE6 : 0n,
    dexImpactBps: args.dexImpactBps,
    oracleUpdatedTs: args.nowSec,
    oracleUpdatedSlot: (args.nowSec * 5n) / 2n,
    maxStalenessSlots: 150n,
    priceUpdateCount: 1n,
    ewmaVarE12: args.ewmaVarE12,

    targetCrBps: 15_000n,
    lowerCrBps: 13_500n,
    upperCrBps: 16_500n,
    shortTargetCrBps: 17_500n,
    shortLowerCrBps: 15_000n,
    shortUpperCrBps: 20_500n,
    shortBorrowCapBps: 5_000n,
    longLeverageFeeBps: 600n,
    carryRateBps: 5_000n, // 50% of realized USDY gain -> Seniors
    mezzYieldBps: 3_500n, // Leveraged Earn receives 35% of realized USDY gains.
    internalSettleFeeBps: 75n,
    maxOracleDevBps: 100n,
    circuitBreakerCrBps: 13_000n,
    maxLongTvlUsd: args.maxLongTvlUsd ?? MAX_LONG_POOL_TVL_USD,
    maxShortDebtUsd: args.maxShortDebtUsd ?? MAX_SHORT_DEBT_USD,
    maxSingleDepositUsd: args.maxSingleDepositUsd ?? MAX_SINGLE_DEPOSIT_USD,

    longRwaSpot: totalLongRwa - shortBorrowRwa,
    longRwaLent: shortBorrowRwa,
    longUsdcBuffer: 0n,
    seniorSupply,
    seniorIndexE6: PRICE_SCALE,
    longJuniorSupply,

    shortUsdyShares,
    shortRwaDebt: shortBorrowRwa,
    shortMezzSupply,
    mezzIndexE6: PRICE_SCALE,
    shortJuniorSupply,

    deskRwaReserve: args.seed.deskRwaReserve,
    deskUsdcReserve: args.seed.deskUsdcReserve,

    rebalanceCount: 0n,
    internalSettleCount: 0n,
    recallCount: 0n,
    accruedCarryUsdc: 0n,
    lastCarryTs: args.nowSec,

    authority: "HugetailDemoAuthority1111111111111111111111",
    keeper: "HugetailSmallKeeper111111111111111111111111",
    rwaMint: args.rwaMint,
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    seniorMint: "htUSDSeniorMint1111111111111111111111111111",
    longMint: "LongJuniorMint11111111111111111111111111111",
    shortMint: "ShortJuniorMint1111111111111111111111111111",
    mezzMint: "11111111111111111111111111111111",

    bump: 255,
    paused: 0,
    dexQuoteLive: args.dexQuoteLive ? 1 : 0,
    usdySwapSlipBps: args.usdySwapSlipBps,
    rwaDecimals: args.rwaDecimals
  }
}

export function longTotalRwa(m: MarketState): bigint {
  return m.longRwaSpot + m.longRwaLent
}

export function longTvlUsd(m: MarketState): bigint {
  return rwaToUsd(longTotalRwa(m), m.oraclePriceE6) + m.longUsdcBuffer
}

export function longEffectiveCrBps(m: MarketState): bigint | null {
  const srLiab = seniorLiabilityUsd(m)
  const netLiability = srLiab > m.longUsdcBuffer ? srLiab - m.longUsdcBuffer : 0n
  if (netLiability === 0n) return null
  const rwaUsd = rwaToUsd(longTotalRwa(m), m.oraclePriceE6)
  return (rwaUsd * BPS_SCALE) / netLiability
}

export function longJuniorNavE6(m: MarketState): bigint {
  if (m.longJuniorSupply === 0n) return PRICE_SCALE
  const tvl = longTvlUsd(m)
  const srLiab = seniorLiabilityUsd(m)
  const equity = tvl > srLiab ? tvl - srLiab : 0n
  return (equity * PRICE_SCALE) / m.longJuniorSupply
}

export function shortCrBps(m: MarketState): bigint | null {
  if (m.shortRwaDebt === 0n) return null
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  if (debtUsd === 0n) return null
  return (shortVaultUsd(m) * BPS_SCALE) / debtUsd
}

export function shortJuniorEquityUsd(m: MarketState): bigint {
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const vaultUsd = shortVaultUsd(m)
  const mezzLiab = mezzLiabilityUsd(m)
  const totalEq = vaultUsd > debtUsd ? vaultUsd - debtUsd : 0n
  return totalEq > mezzLiab ? totalEq - mezzLiab : 0n
}

export function shortJuniorNavE6(m: MarketState): bigint {
  if (m.shortJuniorSupply === 0n) return PRICE_SCALE
  return (shortJuniorEquityUsd(m) * PRICE_SCALE) / m.shortJuniorSupply
}

export function shortJuniorLeverageBps(m: MarketState): bigint {
  if (m.shortRwaDebt === 0n) return 0n
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const jrEq = shortJuniorEquityUsd(m)
  if (jrEq === 0n) return 999_999n
  return (debtUsd * BPS_SCALE) / jrEq
}

export function remainingShortBorrowCapacity(m: MarketState): bigint {
  const maxLent = (longTotalRwa(m) * m.shortBorrowCapBps) / BPS_SCALE
  const byCap = maxLent > m.longRwaLent ? maxLent - m.longRwaLent : 0n
  return minBigInt(byCap, m.longRwaSpot)
}

/** Maximum additional margin at the current target leverage. Invert the
 * program's two floor divisions so an order at the exact boundary can fill. */
export function shortCapacityUsd(m: MarketState): bigint {
  const room = remainingShortBorrowCapacity(m)
  if (room <= 0n || m.oraclePriceE6 <= 0n || shortJuniorNavE6(m) <= 0n || m.paused) return 0n
  const inventoryUsd = ((room + 1n) * m.oraclePriceE6 - 1n) / PRICE_SCALE
  const debtRoom = m.maxShortDebtUsd - rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const borrow = minBigInt(inventoryUsd, minBigInt(debtRoom, m.deskUsdcReserve))
  if (borrow <= 0n) return 0n
  return ((borrow + 1n) * BPS_SCALE - 1n) / targetShortLeverageBps(m.ewmaVarE12)
}

export function computeLongRebalance(m: MarketState): LongRebalancePlan {
  const cr = longEffectiveCrBps(m)
  if (cr === null) return { kind: "none" }
  const srLiab = seniorLiabilityUsd(m)
  const netLiability = srLiab > m.longUsdcBuffer ? srLiab - m.longUsdcBuffer : 0n
  if (netLiability === 0n) return { kind: "none" }

  const rwaUsd = rwaToUsd(longTotalRwa(m), m.oraclePriceE6)
  const c = m.targetCrBps
  const denom = c - BPS_SCALE
  if (denom <= 0n) return { kind: "none" }

  if (cr < m.lowerCrBps) {
    const targetRwa = c * netLiability
    const scaledR = rwaUsd * BPS_SCALE
    if (targetRwa <= scaledR) return { kind: "none" }
    const deltaUsd = (targetRwa - scaledR) / denom
    const desiredRwa = usdToRwa(deltaUsd, m.oraclePriceE6)
    const maxFromDesk = usdToRwa(m.deskUsdcReserve, m.oraclePriceE6)
    const rwaAmount = minBigInt(minBigInt(desiredRwa, m.longRwaSpot), maxFromDesk)
    if (rwaAmount <= 0n) return { kind: "none" }
    const usdcAmount = minBigInt(rwaToUsd(rwaAmount, m.oraclePriceE6), m.deskUsdcReserve)
    return { kind: "sell_rwa_for_usdc", rwaAmount, usdcAmount }
  }

  if (cr > m.upperCrBps && m.longUsdcBuffer > 0n) {
    const targetRwa = c * netLiability
    const scaledR = rwaUsd * BPS_SCALE
    if (scaledR <= targetRwa) return { kind: "none" }
    const deltaUsd = (scaledR - targetRwa) / denom
    const maxFromDesk = rwaToUsd(m.deskRwaReserve, m.oraclePriceE6)
    const usdcAmount = minBigInt(minBigInt(deltaUsd, m.longUsdcBuffer), maxFromDesk)
    const rwaAmount = minBigInt(usdToRwa(usdcAmount, m.oraclePriceE6), m.deskRwaReserve)
    if (rwaAmount <= 0n) return { kind: "none" }
    return { kind: "buy_rwa_with_usdc", usdcAmount, rwaAmount }
  }

  return { kind: "none" }
}

function buildDexCover(m: MarketState, desiredDeltaUsd: bigint): ShortRebalancePlan {
  const vaultUsd = shortVaultUsd(m)
  const desiredRwa = usdToRwa(desiredDeltaUsd, m.oraclePriceE6)
  const maxUsdcOut = (vaultUsd * BPS_SCALE) / (BPS_SCALE + BigInt(m.usdySwapSlipBps))
  const rwaAmount = minBigInt(
    minBigInt(minBigInt(desiredRwa, m.shortRwaDebt), m.deskRwaReserve),
    usdToRwa(maxUsdcOut, m.oraclePriceE6)
  )
  if (rwaAmount <= 0n) return { kind: "none" }
  const usdcValue = minBigInt(rwaToUsd(rwaAmount, m.oraclePriceE6), maxUsdcOut)
  const usdySharesSpent = minBigInt(
    usdySharesForUsdcOut(usdcValue, m.usdyPriceE6, m.usdySwapSlipBps),
    m.shortUsdyShares
  )
  return { kind: "buy_rwa_to_cover", usdySharesSpent, usdcValue, rwaAmount }
}

function buildInternalSettle(
  m: MarketState,
  desiredDeltaUsd: bigint,
  isEmergency: boolean
): ShortRebalancePlan {
  if (!isEmergency) {
    if (m.dexQuoteLive === 0 || oracleDexDivergenceBps(m) > m.maxOracleDevBps) {
      return buildDexCover(m, desiredDeltaUsd)
    }
  }
  const settlePx = m.dexQuoteLive === 1 ? maxBigInt(m.oraclePriceE6, m.dexPriceE6) : m.oraclePriceE6
  const vaultUsd = shortVaultUsd(m)
  const feeBps = effectiveInternalSettleFeeBps(m)
  const maxPrincipal = (vaultUsd * BPS_SCALE) / (BPS_SCALE + feeBps + BigInt(m.usdySwapSlipBps))
  const debtUsd = rwaToUsd(m.shortRwaDebt, settlePx)
  const principal = minBigInt(minBigInt(desiredDeltaUsd, debtUsd), maxPrincipal)
  const rwaDebtRepaid = minBigInt(usdToRwa(principal, settlePx), m.shortRwaDebt)
  if (rwaDebtRepaid <= 0n) return { kind: "none" }
  const actualPrincipal = rwaToUsd(rwaDebtRepaid, settlePx)
  const feeToLongPool = (actualPrincipal * feeBps) / BPS_SCALE
  const usdcToLongBuffer = minBigInt(actualPrincipal + feeToLongPool, vaultUsd)
  const usdySharesSpent = minBigInt(
    usdySharesForUsdcOut(usdcToLongBuffer, m.usdyPriceE6, m.usdySwapSlipBps),
    m.shortUsdyShares
  )
  return { kind: "internal_usdc_settle", rwaDebtRepaid, usdySharesSpent, usdcToLongBuffer, feeToLongPool }
}

export function computeShortRebalance(m: MarketState, preferInternal = false): ShortRebalancePlan {
  if (m.shortRwaDebt === 0n) return { kind: "none" }
  const poolCr = shortCrBps(m)
  if (poolCr === null) return { kind: "none" }

  const vaultUsd = shortVaultUsd(m)
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const jrEq = shortJuniorEquityUsd(m)
  const jrLev = shortJuniorLeverageBps(m)

  const jrExhausted = m.shortMezzSupply > 0n && m.shortJuniorSupply > 0n && jrEq <= m.shortJuniorSupply / 33n
  if (poolCr < m.circuitBreakerCrBps || jrExhausted) {
    let desired = debtUsd
    if (!jrExhausted) {
      const targetU = 16_000n * debtUsd
      const scaledU = vaultUsd * BPS_SCALE
      desired = targetU > scaledU ? (targetU - scaledU) / 6_000n : 0n
    }
    if (desired > 0n) {
      const desiredRwa = usdToRwa(desired, m.oraclePriceE6)
      if (!preferInternal && m.dexImpactBps <= DEX_STRESS_IMPACT_BPS && desiredRwa <= m.deskRwaReserve) {
        const dexAct = buildDexCover(m, desired)
        if (dexAct.kind !== "none") return dexAct
      }
      return buildInternalSettle(m, desired, true)
    }
  }

  const targetL = targetShortLeverageBps(m.ewmaVarE12)
  const upperL = (targetL * SHORT_UPPER_LEV_MULT_PCT) / 100n
  const lowerL = (targetL * SHORT_LOWER_LEV_MULT_PCT) / 100n

  if (jrLev > upperL) {
    const targetDebt = (targetL * jrEq) / BPS_SCALE
    const deltaUsd = debtUsd > targetDebt ? debtUsd - targetDebt : 0n
    if (deltaUsd <= 0n) return { kind: "none" }
    const desiredRwa = usdToRwa(deltaUsd, m.oraclePriceE6)
    const dexStressed =
      preferInternal || m.dexImpactBps > DEX_STRESS_IMPACT_BPS || desiredRwa > m.deskRwaReserve
    if (dexStressed) return buildInternalSettle(m, deltaUsd, false)
    return buildDexCover(m, deltaUsd)
  }

  const longCr = longEffectiveCrBps(m)
  if (jrLev < lowerL && (longCr === null || longCr >= m.lowerCrBps)) {
    const targetDebt = minBigInt((targetL * jrEq) / BPS_SCALE, m.maxShortDebtUsd)
    const deltaUsd = targetDebt - debtUsd
    if (deltaUsd <= 0n) return { kind: "none" }
    const desiredRwa = usdToRwa(deltaUsd, m.oraclePriceE6)
    const borrowRoom = remainingShortBorrowCapacity(m)
    const maxFromDesk = usdToRwa(m.deskUsdcReserve, m.oraclePriceE6)
    const rwaAmount = minBigInt(minBigInt(desiredRwa, borrowRoom), maxFromDesk)
    if (rwaAmount <= 0n) return { kind: "none" }
    const usdcValue = minBigInt(rwaToUsd(rwaAmount, m.oraclePriceE6), m.deskUsdcReserve)
    const usdySharesMinted = usdySharesForUsdcIn(usdcValue, m.usdyPriceE6, m.usdySwapSlipBps)
    return { kind: "borrow_and_sell_to_relever", rwaAmount, usdcValue, usdySharesMinted }
  }

  return { kind: "none" }
}

export interface ShortCoverTrigger {
  isEmergency: boolean
  maxRwaToCover: bigint
  settlePxE6: bigint
  feeBps: bigint
  internalAllowed: boolean
}

/** Mirrors Rust `compute_short_cover_trigger`: checks Stage-2 CB and Stage-1 upper leverage band. */
export function computeShortCoverTrigger(m: MarketState): ShortCoverTrigger | null {
  if (m.shortRwaDebt === 0n || m.longRwaLent === 0n) return null
  const poolCr = shortCrBps(m)
  const vaultUsd = shortVaultUsd(m)
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const jrEq = shortJuniorEquityUsd(m)
  const jrLev = shortJuniorLeverageBps(m)
  const settlePxE6 =
    m.dexQuoteLive === 1 && m.dexPriceE6 > m.oraclePriceE6 ? m.dexPriceE6 : m.oraclePriceE6
  const feeBps = effectiveInternalSettleFeeBps(m)

  const jrExhausted =
    m.shortMezzSupply > 0n && m.shortJuniorSupply > 0n && jrEq <= m.shortJuniorSupply / 33n
  if ((poolCr !== null && poolCr < m.circuitBreakerCrBps) || jrExhausted) {
    let desiredDeltaUsd = 0n
    if (jrExhausted) {
      desiredDeltaUsd = debtUsd
    } else {
      const targetU = 16_000n * debtUsd
      const scaledU = vaultUsd * BPS_SCALE
      desiredDeltaUsd = targetU > scaledU ? (targetU - scaledU) / 6_000n : 0n
    }
    const maxRwa = minBigInt(
      minBigInt(usdToRwa(desiredDeltaUsd, m.oraclePriceE6), m.shortRwaDebt),
      m.longRwaLent
    )
    if (maxRwa <= 0n) return null
    return {
      isEmergency: true,
      maxRwaToCover: maxRwa,
      settlePxE6,
      feeBps,
      internalAllowed: true
    }
  }

  const targetL = targetShortLeverageBps(m.ewmaVarE12)
  const upperL = (targetL * SHORT_UPPER_LEV_MULT_PCT) / 100n
  if (jrLev > upperL) {
    const targetDebt = (targetL * jrEq) / BPS_SCALE
    const deltaUsd = debtUsd > targetDebt ? debtUsd - targetDebt : 0n
    const maxRwa = minBigInt(
      minBigInt(usdToRwa(deltaUsd, m.oraclePriceE6), m.shortRwaDebt),
      m.longRwaLent
    )
    if (maxRwa <= 0n) return null
    const internalAllowed =
      m.dexQuoteLive === 1 && oracleDexDivergenceBps(m) <= m.maxOracleDevBps
    return {
      isEmergency: false,
      maxRwaToCover: maxRwa,
      settlePxE6,
      feeBps,
      internalAllowed
    }
  }

  return null
}

export function applyLongRebalance(m: MarketState): LongRebalancePlan {
  const plan = computeLongRebalance(m)
  if (plan.kind === "sell_rwa_for_usdc") {
    m.longRwaSpot -= plan.rwaAmount
    m.longUsdcBuffer += plan.usdcAmount
    m.deskRwaReserve += plan.rwaAmount
    m.deskUsdcReserve -= plan.usdcAmount
    m.rebalanceCount += 1n
  } else if (plan.kind === "buy_rwa_with_usdc") {
    m.longUsdcBuffer -= plan.usdcAmount
    m.longRwaSpot += plan.rwaAmount
    m.deskRwaReserve -= plan.rwaAmount
    m.deskUsdcReserve += plan.usdcAmount
    m.rebalanceCount += 1n
  }
  return plan
}

export function applyShortRebalance(m: MarketState, preferInternal = false): ShortRebalancePlan {
  const plan = computeShortRebalance(m, preferInternal)
  if (plan.kind === "buy_rwa_to_cover") {
    m.shortUsdyShares -= plan.usdySharesSpent
    m.shortRwaDebt -= plan.rwaAmount
    m.deskRwaReserve -= plan.rwaAmount
    m.deskUsdcReserve += plan.usdcValue
    m.longRwaLent = m.longRwaLent > plan.rwaAmount ? m.longRwaLent - plan.rwaAmount : 0n
    m.longRwaSpot += plan.rwaAmount
    m.rebalanceCount += 1n
  } else if (plan.kind === "internal_usdc_settle") {
    m.shortUsdyShares -= plan.usdySharesSpent
    m.shortRwaDebt -= plan.rwaDebtRepaid
    m.longRwaLent = m.longRwaLent > plan.rwaDebtRepaid ? m.longRwaLent - plan.rwaDebtRepaid : 0n
    m.longUsdcBuffer += plan.usdcToLongBuffer
    m.accruedCarryUsdc += plan.feeToLongPool
    m.internalSettleCount += 1n
    m.rebalanceCount += 1n
  } else if (plan.kind === "borrow_and_sell_to_relever") {
    m.longRwaSpot -= plan.rwaAmount
    m.longRwaLent += plan.rwaAmount
    m.deskRwaReserve += plan.rwaAmount
    m.deskUsdcReserve -= plan.usdcValue
    m.shortRwaDebt += plan.rwaAmount
    m.shortUsdyShares += plan.usdySharesMinted
    m.rebalanceCount += 1n
  }
  return plan
}

export function applyAccrueCarry(
  m: MarketState,
  nowSec: bigint
): { shortCarryUsd: bigint; longFeeUsd: bigint; seniorIndexDelta: bigint; mezzIndexDelta: bigint } {
  if (nowSec <= m.lastCarryTs && m.usdyPriceE6 <= m.lastAccruedUsdyPriceE6) {
    return { shortCarryUsd: 0n, longFeeUsd: 0n, seniorIndexDelta: 0n, mezzIndexDelta: 0n }
  }
  const elapsed =
    nowSec > m.lastCarryTs ? minBigInt(nowSec - m.lastCarryTs, MAX_ACCRUAL_ELAPSED_SECS) : 0n

  const longBufferGainUsd =
    m.usdyPriceE6 > m.lastAccruedUsdyPriceE6 && m.lastAccruedUsdyPriceE6 > 0n && m.longUsdcBuffer > 0n
      ? (m.longUsdcBuffer * (m.usdyPriceE6 - m.lastAccruedUsdyPriceE6)) / m.lastAccruedUsdyPriceE6
      : 0n
  if (longBufferGainUsd > 0n) {
    m.longUsdcBuffer += longBufferGainUsd
  }

  const usdyGainUsd =
    m.usdyPriceE6 > m.lastAccruedUsdyPriceE6 && m.shortUsdyShares > 0n
      ? rwaToUsd(m.shortUsdyShares, m.usdyPriceE6 - m.lastAccruedUsdyPriceE6)
      : 0n

  const vaultUsd = shortVaultUsd(m)
  const debtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const shortSurplus = vaultUsd > debtUsd ? vaultUsd - debtUsd : 0n

  let shortCarryUsd = 0n
  if (usdyGainUsd > 0n && m.shortRwaDebt > 0n && m.carryRateBps > 0n) {
    const rawSr = (usdyGainUsd * m.carryRateBps) / BPS_SCALE
    const netOut = minBigInt(rawSr, shortSurplus / 2n)
    if (netOut > 0n) {
      const shares = minBigInt(
        usdySharesForUsdcOut(netOut, m.usdyPriceE6, m.usdySwapSlipBps),
        m.shortUsdyShares
      )
      shortCarryUsd = netOut
      m.shortUsdyShares -= shares
      m.longUsdcBuffer += shortCarryUsd
      m.accruedCarryUsdc += shortCarryUsd
    }
  }

  // Charge 6% Long leverage fee ONLY on net stock-financed Senior claim (S - B), never on idle buffer cash!
  const srLiab = seniorLiabilityUsd(m)
  const netSrLiab = srLiab > m.longUsdcBuffer ? srLiab - m.longUsdcBuffer : 0n
  const longJrEq = longTvlUsd(m) > srLiab ? longTvlUsd(m) - srLiab : 0n
  const rawLongFee =
    elapsed > 0n && netSrLiab > 0n && m.longLeverageFeeBps > 0n
      ? (netSrLiab * m.longLeverageFeeBps * elapsed) / BPS_SCALE / SECONDS_PER_YEAR
      : 0n
  const longFeeUsd = minBigInt(rawLongFee, longJrEq / 10n)

  let seniorIndexDelta = 0n
  const totalSeniorYield = longFeeUsd + shortCarryUsd
  if (m.seniorSupply > 0n && totalSeniorYield > 0n) {
    seniorIndexDelta = (totalSeniorYield * PRICE_SCALE) / m.seniorSupply
    m.seniorIndexE6 += seniorIndexDelta
  }

  let mezzIndexDelta = 0n
  if (usdyGainUsd > 0n && m.shortMezzSupply > 0n && m.mezzYieldBps > 0n) {
    const mezzGain = (usdyGainUsd * m.mezzYieldBps) / BPS_SCALE
    const delta = (mezzGain * PRICE_SCALE) / m.shortMezzSupply
    const candidate = m.mezzIndexE6 + delta
    const postEq = shortVaultUsd(m) > debtUsd ? shortVaultUsd(m) - debtUsd : 0n
    if (rwaToUsd(m.shortMezzSupply, candidate) <= postEq) {
      m.mezzIndexE6 = candidate
      mezzIndexDelta = delta
    }
  }

  if (m.usdyPriceE6 > m.lastAccruedUsdyPriceE6) {
    m.lastAccruedUsdyPriceE6 = m.usdyPriceE6
  }
  // The senior index has 6 decimals, so a leverage fee accrued over too short a window rounds to
  // no change. Keep the clock where it was in that case so the fee keeps building until it is
  // large enough to move the index, instead of being dropped. Mirrors the program.
  const feeRoundedAway = longFeeUsd > 0n && shortCarryUsd === 0n && seniorIndexDelta === 0n
  if (nowSec > m.lastCarryTs && !feeRoundedAway) {
    m.lastCarryTs = nowSec
  }
  return { shortCarryUsd, longFeeUsd, seniorIndexDelta, mezzIndexDelta }
}

export function applyMintSenior(m: MarketState, rwaAmount: bigint): bigint {
  if (rwaAmount <= 0n) throw new Error("Amount must be positive")
  const usd = rwaToUsd(rwaAmount, m.oraclePriceE6)
  if (usd > m.maxSingleDepositUsd) throw new Error("Deposit exceeds dynamic single-tx cap")
  if (longTvlUsd(m) + usd > m.maxLongTvlUsd) throw new Error("Deposit exceeds dynamic Long Pool TVL cap")
  const shares = usdToRwa(usd, m.seniorIndexE6)
  m.longRwaSpot += rwaAmount
  m.seniorSupply += shares
  return shares
}

export function applyRedeemSenior(
  m: MarketState,
  seniorShares: bigint
): { recalledRwa: bigint; payoutUsd: bigint } {
  if (seniorShares <= 0n || seniorShares > m.seniorSupply) throw new Error("Invalid senior amount")
  const nav = seniorNavE6(m)
  let remaining = rwaToUsd(seniorShares, nav)
  const fromBuffer = minBigInt(remaining, m.longUsdcBuffer)
  m.longUsdcBuffer -= fromBuffer
  remaining -= fromBuffer

  if (remaining > 0n) {
    const slipFeeBps = minBigInt(m.dexImpactBps, 200n)
    const feeUsd = (remaining * slipFeeBps) / BPS_SCALE
    remaining = remaining > feeUsd ? remaining - feeUsd : 0n
  }
  const payoutUsd = fromBuffer + remaining

  if (remaining > 0n && m.longRwaSpot > 0n && m.deskUsdcReserve > 0n) {
    const spotUsd = rwaToUsd(m.longRwaSpot, m.oraclePriceE6)
    const fromSpotUsd = minBigInt(minBigInt(remaining, spotUsd), m.deskUsdcReserve)
    const rwaSold = minBigInt(usdToRwa(fromSpotUsd, m.oraclePriceE6), m.longRwaSpot)
    const actualUsd = minBigInt(rwaToUsd(rwaSold, m.oraclePriceE6), m.deskUsdcReserve)
    m.longRwaSpot -= rwaSold
    m.deskRwaReserve += rwaSold
    m.deskUsdcReserve -= actualUsd
    remaining = remaining > actualUsd ? remaining - actualUsd : 0n
  }

  let recalledRwa = 0n
  if (remaining > 0n && m.shortRwaDebt > 0n) {
    recalledRwa = minBigInt(
      minBigInt(usdToRwa(remaining, m.oraclePriceE6), m.shortRwaDebt),
      m.longRwaLent
    )
    const recallUsd = rwaToUsd(recalledRwa, m.oraclePriceE6)
    const shares = usdToRwa(recallUsd, m.usdyPriceE6)
    if (shares > m.shortUsdyShares) throw new Error("Insufficient short USDY liquidity")
    m.shortUsdyShares -= shares
    m.shortRwaDebt -= recalledRwa
    m.longRwaLent -= recalledRwa
    m.recallCount += 1n
    remaining = remaining > recallUsd ? remaining - recallUsd : 0n
  }

  const dustAllowance = m.oraclePriceE6 / PRICE_SCALE + 100n
  if (remaining > dustAllowance) throw new Error("Insufficient liquidity for senior redemption")
  m.seniorSupply -= seniorShares
  return { recalledRwa, payoutUsd }
}

export function applyMintLong(m: MarketState, rwaAmount: bigint): bigint {
  if (rwaAmount <= 0n) throw new Error("Amount must be positive")
  const nav = longJuniorNavE6(m)
  if (nav <= 0n) throw new Error("Long junior NAV is zero")
  const usd = rwaToUsd(rwaAmount, m.oraclePriceE6)
  if (usd > m.maxSingleDepositUsd) throw new Error("Deposit exceeds dynamic single-tx cap")
  if (longTvlUsd(m) + usd > m.maxLongTvlUsd) throw new Error("Deposit exceeds dynamic Long Pool TVL cap")
  const shares = (usd * PRICE_SCALE) / nav
  m.longRwaSpot += rwaAmount
  m.longJuniorSupply += shares
  return shares
}

export function applyRedeemLong(m: MarketState, shares: bigint): bigint {
  if (shares <= 0n || shares > m.longJuniorSupply) throw new Error("Invalid share amount")
  const nav = longJuniorNavE6(m)
  const usd = (shares * nav) / PRICE_SCALE
  const rwaOut = usdToRwa(usd, m.oraclePriceE6)
  const fromSpot = minBigInt(rwaOut, m.longRwaSpot)
  const rwaRem = rwaOut - fromSpot
  const bufNeeded = rwaRem > 0n ? rwaToUsd(rwaRem, m.oraclePriceE6) : 0n
  if (bufNeeded > m.longUsdcBuffer) throw new Error("Insufficient spot RWA or buffer liquidity")

  m.longRwaSpot -= fromSpot
  m.longUsdcBuffer -= bufNeeded
  m.longJuniorSupply -= shares
  if (m.seniorSupply > 0n) {
    const postCr = longEffectiveCrBps(m)
    if (postCr !== null && postCr < m.lowerCrBps) {
      m.longRwaSpot += fromSpot
      m.longUsdcBuffer += bufNeeded
      m.longJuniorSupply += shares
      throw new Error("Cannot redeem Long Junior below 135% Long Pool CR safety floor")
    }
  }
  return rwaOut
}

export function applyOpenShort(m: MarketState, usdcMargin: bigint): { shares: bigint; borrowedRwa: bigint } {
  if (usdcMargin <= 0n) throw new Error("Margin must be positive")
  if (usdcMargin > m.maxSingleDepositUsd) throw new Error("Margin exceeds dynamic single-tx cap")
  const nav = shortJuniorNavE6(m)
  if (nav <= 0n) throw new Error("Short junior NAV is zero")
  const targetL = targetShortLeverageBps(m.ewmaVarE12)
  const borrowUsd = (usdcMargin * targetL) / BPS_SCALE
  if (rwaToUsd(m.shortRwaDebt, m.oraclePriceE6) + borrowUsd > m.maxShortDebtUsd) {
    throw new Error("Short open exceeds dynamic Short Debt cap")
  }
  const borrowRwa = usdToRwa(borrowUsd, m.oraclePriceE6)
  const maxBorrow = remainingShortBorrowCapacity(m)
  if (borrowRwa > maxBorrow) throw new Error("Short borrow cap exceeded (max 50% of Long Pool RWA)")
  if (borrowUsd > m.deskUsdcReserve) throw new Error("Insufficient desk USDC liquidity")
  const shares = (usdcMargin * PRICE_SCALE) / nav
  const newUsdyShares = usdySharesForUsdcIn(usdcMargin + borrowUsd, m.usdyPriceE6, m.usdySwapSlipBps)

  m.longRwaSpot -= borrowRwa
  m.longRwaLent += borrowRwa
  m.deskRwaReserve += borrowRwa
  m.deskUsdcReserve -= borrowUsd
  m.shortRwaDebt += borrowRwa
  m.shortUsdyShares += newUsdyShares
  m.shortJuniorSupply += shares
  return { shares, borrowedRwa: borrowRwa }
}

export function applyCloseShort(m: MarketState, shares: bigint): { payoutUsd: bigint; repaidRwa: bigint } {
  if (shares <= 0n || shares > m.shortJuniorSupply) throw new Error("Invalid short share amount")
  const jrEq = shortJuniorEquityUsd(m)
  const payoutUsd = (jrEq * shares) / m.shortJuniorSupply
  const debtToRepay = (m.shortRwaDebt * shares) / m.shortJuniorSupply
  const repayCost = rwaToUsd(debtToRepay, m.oraclePriceE6)
  if (debtToRepay > m.deskRwaReserve) throw new Error("Insufficient desk RWA liquidity")
  if (payoutUsd + repayCost > shortVaultUsd(m)) throw new Error("Short pool insolvent")
  const sharesOut = minBigInt(usdToRwa(payoutUsd + repayCost, m.usdyPriceE6), m.shortUsdyShares)

  m.deskRwaReserve -= debtToRepay
  m.deskUsdcReserve += repayCost
  m.longRwaLent = m.longRwaLent > debtToRepay ? m.longRwaLent - debtToRepay : 0n
  m.longRwaSpot += debtToRepay
  m.shortRwaDebt -= debtToRepay
  m.shortUsdyShares -= sharesOut
  m.shortJuniorSupply -= shares
  return { payoutUsd, repaidRwa: debtToRepay }
}

/** Mirror mezz_deposit_capacity_usd in the program. All inputs are in microdollars. */
export function mezzDepositCapacityUsd(m: MarketState): bigint {
  const debt = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
  const vault = shortVaultUsd(m)
  if (!debt || vault - debt < mezzLiabilityUsd(m)) return 0n
  return maxBigInt(0n, (debt * m.shortTargetCrBps) / BPS_SCALE - vault)
}

export function checkMezzDeposit(m: MarketState, amount: bigint): void {
  if (amount > mezzDepositCapacityUsd(m)) {
    throw new Error("Deposit exceeds Leveraged Earn capacity. Check the latest available amount.")
  }
}

export function applyDepositMezz(m: MarketState, usdcAmount: bigint): bigint {
  if (usdcAmount <= 0n) throw new Error("Amount must be positive")
  if (usdcAmount > m.maxSingleDepositUsd) throw new Error("Deposit exceeds dynamic single-tx cap")
  checkMezzDeposit(m, usdcAmount)
  const nav = mezzNavE6(m)
  if (nav <= 0n) throw new Error("Leveraged Earn NAV is zero")
  const shares = (usdcAmount * PRICE_SCALE) / nav
  const newUsdyShares = usdySharesForUsdcIn(usdcAmount, m.usdyPriceE6, m.usdySwapSlipBps)
  if (!shares || !newUsdyShares) throw new Error("Amount too small to mint Leveraged Earn")
  const next = { ...m, shortUsdyShares: m.shortUsdyShares + newUsdyShares, shortMezzSupply: m.shortMezzSupply + shares }
  if (mezzNavE6(next) < m.mezzIndexE6) throw new Error("Insufficient collateral after swap costs")
  m.shortUsdyShares = next.shortUsdyShares
  m.shortMezzSupply = next.shortMezzSupply
  return shares
}

export function applyWithdrawMezz(m: MarketState, mezzShares: bigint): bigint {
  if (mezzShares <= 0n || mezzShares > m.shortMezzSupply) throw new Error("Invalid Leveraged Earn share amount")
  const nav = mezzNavE6(m)
  const payoutUsd = (mezzShares * nav) / PRICE_SCALE
  const sharesSpent = usdySharesForUsdcOut(payoutUsd, m.usdyPriceE6, m.usdySwapSlipBps)
  if (sharesSpent > m.shortUsdyShares) throw new Error("Insufficient short USDY liquidity")

  m.shortUsdyShares -= sharesSpent
  m.shortMezzSupply -= mezzShares
  if (m.shortRwaDebt > 0n) {
    const postCr = shortCrBps(m)
    if (postCr !== null && postCr < m.shortLowerCrBps) {
      // Revert state mutation if withdrawal breaks the 150% safety floor
      m.shortUsdyShares += sharesSpent
      m.shortMezzSupply += mezzShares
      throw new Error("This Leveraged Earn withdrawal would leave the short pool below 150% collateral.")
    }
  }
  return payoutUsd
}
