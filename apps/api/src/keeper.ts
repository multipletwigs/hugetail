import {
  fetchLiveMarketFeeds,
  fetchReal30dEwmaVarE12,
  type LiveMarketFeeds
} from "./coingecko.ts"
import {
  applyAccrueCarry,
  applyCloseShort,
  applyDepositMezz,
  applyLongRebalance,
  applyMintLong,
  applyMintSenior,
  applyOpenShort,
  applyRedeemLong,
  applyRedeemSenior,
  applyShortRebalance,
  applyWithdrawMezz,
  computeLongRebalance,
  computeShortRebalance,
  createInitialMarketFromLiveData,
  DEX_STRESS_IMPACT_BPS,
  effectiveInternalSettleFeeBps,
  estimatedAnnVolBps,
  longEffectiveCrBps,
  longJuniorNavE6,
  longTotalRwa,
  longTvlUsd,
  mezzLiabilityUsd,
  oracleDexDivergenceBps,
  remainingShortBorrowCapacity,
  rwaToUsd,
  seniorLiabilityUsd,
  shortCrBps,
  shortJuniorEquityUsd,
  shortJuniorLeverageBps,
  shortJuniorNavE6,
  shortVaultUsd,
  targetShortLeverageBps,
  updateEwmaVar,
  type MarketState
} from "./engine.ts"
import type { MarketConfig } from "./marketConfig.ts"
import { tryCreateOnChainBridge, type OnChainBridge } from "./solana.ts"

export interface PriceTick {
  ts: number
  rwaUsd: number
  dexPriceUsd: number
  usdyUsd: number
  goldUsd: number
  dexImpactBps: number
}

export interface KeeperEvent {
  id: string
  ts: number
  kind:
    | "publish_price"
    | "rebalance_long"
    | "rebalance_short"
    | "internal_settle"
    | "accrue_carry"
    | "mint_senior"
    | "redeem_senior"
    | "mint_long"
    | "redeem_long"
    | "open_short"
    | "close_short"
    | "deposit_mezz"
    | "withdraw_mezz"
    | "reset"
  summary: string
  txSignature?: string
  longCrPct?: number | null
  shortCrPct?: number | null
}

export type MarketActionRequest =
  | { type: "mint_senior"; amount: number }
  | { type: "redeem_senior"; amount: number }
  | { type: "mint_long"; amount: number }
  | { type: "redeem_long"; amount: number }
  | { type: "open_short"; amount: number }
  | { type: "close_short"; amount: number }
  | { type: "deposit_mezz"; amount: number }
  | { type: "withdraw_mezz"; amount: number }
  | { type: "reset" }

interface PaperPortfolio {
  startedAt: number
  entryRwaUsd: number
  entryUsdyUsd: number
  // $10,000 hypothetical allocation into each of the 4 tranches at boot
  htUsdShares: number
  longJuniorShares: number
  mezzShares: number
  shortJuniorShares: number
}

function toNum(v: bigint, scale = 1_000_000): number {
  return Number(v) / scale
}

function toFixed6(n: number): bigint {
  return BigInt(Math.max(0, Math.round(n * 1_000_000)))
}

function crPct(bps: bigint | null): number | null {
  return bps === null ? null : Number(bps) / 100
}

function simSeed(cfg: MarketConfig) {
  return {
    seed: {
      longRwa: toFixed6(cfg.seed.longRwa),
      shortBorrowRwa: toFixed6(cfg.seed.shortBorrowRwa),
      deskRwaReserve: toFixed6(cfg.seed.deskRwaReserve),
      deskUsdcReserve: toFixed6(cfg.seed.deskUsdcReserve)
    },
    rwaMint: cfg.dex.mint
  }
}

function createPaperPortfolio(m: MarketState): PaperPortfolio {
  const stake = 10_000
  return {
    startedAt: Date.now(),
    entryRwaUsd: toNum(m.oraclePriceE6),
    entryUsdyUsd: toNum(m.usdyPriceE6),
    htUsdShares: stake / toNum(m.seniorIndexE6),
    longJuniorShares: stake / toNum(longJuniorNavE6(m)),
    mezzShares: stake / toNum(m.mezzIndexE6),
    shortJuniorShares: stake / toNum(shortJuniorNavE6(m))
  }
}

export class SmallKeeper {
  private readonly cfg: MarketConfig
  private bridge: OnChainBridge | undefined
  private market: MarketState
  private lastFeed: LiveMarketFeeds
  private initialEwmaVarE12: bigint
  private paper: PaperPortfolio
  private shockPct = 0
  private autoRebalance = true
  private events: KeeperEvent[] = []
  private priceHistory: PriceTick[] = []
  private listeners = new Set<(snap: ReturnType<SmallKeeper["getSnapshot"]>) => void>()
  private eventSeq = 1
  private pollTimer: NodeJS.Timeout | undefined
  private busy = false

  private constructor(
    cfg: MarketConfig,
    market: MarketState,
    feed: LiveMarketFeeds,
    initialEwmaVarE12: bigint,
    bridge: OnChainBridge | undefined
  ) {
    this.cfg = cfg
    this.market = market
    this.lastFeed = feed
    this.initialEwmaVarE12 = initialEwmaVarE12
    this.bridge = bridge
    this.paper = createPaperPortfolio(market)
  }

  static async create(cfg: MarketConfig): Promise<SmallKeeper> {
    const [feed, volSeed] = await Promise.all([
      fetchLiveMarketFeeds(cfg),
      fetchReal30dEwmaVarE12(cfg.coingeckoId)
    ])

    let bridge: OnChainBridge | undefined
    try {
      bridge = await tryCreateOnChainBridge()
    } catch {
      bridge = undefined
    }

    const nowSec = BigInt(Math.floor(Date.now() / 1000))
    const market = bridge
      ? await bridge.fetchMarket()
      : createInitialMarketFromLiveData({
          ...simSeed(cfg),
          rwaPriceE6: feed.rwaPriceE6,
          usdyPriceE6: feed.usdyPriceE6,
          dexPriceE6: feed.dexPriceE6,
          dexImpactBps: BigInt(feed.dexImpactBps),
          dexQuoteLive: feed.dexQuoteLive,
          usdySwapSlipBps: feed.usdySwapSlipBps,
          maxLongTvlUsd: toFixed6(feed.dynamicCaps.maxLongTvlUsd),
          maxShortDebtUsd: toFixed6(feed.dynamicCaps.maxShortDebtUsd),
          maxSingleDepositUsd: toFixed6(feed.dynamicCaps.maxSingleDepositUsd),
          ewmaVarE12: volSeed.ewmaVarE12,
          nowSec
        })

    const keeper = new SmallKeeper(cfg, market, feed, volSeed.ewmaVarE12, bridge)
    keeper.recordTick(feed, toNum(market.oraclePriceE6), toNum(market.dexPriceE6))
    keeper.pushEvent({
      kind: "publish_price",
      summary: `Live boot (${feed.source}): ${cfg.symbol} $${feed.rwaUsd.toFixed(2)}, USDY $${feed.usdyUsd.toFixed(4)}, Jupiter mid $${feed.dexPriceUsd.toFixed(2)} (${feed.dexImpactBps} bps $50k impact), 30d CG vol ${volSeed.annVolPct}%`
    })
    return keeper
  }

  subscribe(listener: (snap: ReturnType<SmallKeeper["getSnapshot"]>) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return
    const snap = this.getSnapshot()
    for (const listener of this.listeners) {
      try {
        listener(snap)
      } catch {
        // Ignore individual closed-stream listener errors.
      }
    }
  }

  private recordTick(feed: LiveMarketFeeds, effectiveRwaUsd: number, effectiveDexUsd: number): void {
    this.priceHistory.push({
      ts: feed.fetchedAt,
      rwaUsd: effectiveRwaUsd,
      dexPriceUsd: effectiveDexUsd,
      usdyUsd: feed.usdyUsd,
      goldUsd: feed.goldUsd,
      dexImpactBps: feed.dexImpactBps
    })
    if (this.priceHistory.length > 60) {
      this.priceHistory.shift()
    }
  }

  startPolling(intervalMs = Number(process.env.KEEPER_POLL_MS ?? "3000")): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      void this.tick().catch(() => {
        // Keep background loop resilient during transient RPC/CG errors.
      })
    }, intervalMs)
    this.pollTimer.unref()
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  private pushEvent(input: Omit<KeeperEvent, "id" | "ts" | "longCrPct" | "shortCrPct">): void {
    this.events.unshift({
      id: `evt-${this.eventSeq++}`,
      ts: Date.now(),
      longCrPct: crPct(longEffectiveCrBps(this.market)),
      shortCrPct: crPct(shortCrBps(this.market)),
      ...input
    })
    if (this.events.length > 40) {
      this.events.length = 40
    }
  }

  async tick(signal?: AbortSignal): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const feed = await fetchLiveMarketFeeds(this.cfg, signal)
      this.lastFeed = feed
      const shockedUsd = Math.max(1, feed.rwaUsd * (1 + this.shockPct / 100))
      const shockedDexUsd = feed.dexQuoteLive
        ? Math.max(1, feed.dexPriceUsd * (1 + this.shockPct / 100))
        : 0
      const effectivePriceE6 = toFixed6(shockedUsd)
      const effectiveDexE6 = feed.dexQuoteLive ? toFixed6(shockedDexUsd) : 0n
      const impactBps = BigInt(feed.dexImpactBps)
      const nowSec = BigInt(Math.floor(Date.now() / 1000))

      const prevPriceE6 = this.market.oraclePriceE6
      const prevDexE6 = this.market.dexPriceE6

      if (this.bridge) {
        const sig = await this.bridge.publishPrice(
          effectivePriceE6,
          feed.usdyPriceE6,
          effectiveDexE6,
          impactBps,
          feed.dexQuoteLive,
          feed.usdySwapSlipBps,
          nowSec
        )
        this.market = await this.bridge.fetchMarket()
        this.pushEvent({
          kind: "publish_price",
          txSignature: sig,
          summary: `Published ${this.cfg.symbol} $${shockedUsd.toFixed(2)} · USDY $${feed.usdyUsd.toFixed(4)} · Jup $${shockedDexUsd.toFixed(2)} (${feed.dexImpactBps} bps)`
        })
      } else {
        const elapsed =
          nowSec > this.market.oracleUpdatedTs ? nowSec - this.market.oracleUpdatedTs : 86_400n
        this.market.ewmaVarE12 = updateEwmaVar(
          this.market.ewmaVarE12,
          this.market.oraclePriceE6,
          effectivePriceE6,
          elapsed
        )
        this.market.oraclePriceE6 = effectivePriceE6
        this.market.usdyPriceE6 = feed.usdyPriceE6
        this.market.dexPriceE6 = effectiveDexE6
        this.market.dexImpactBps = impactBps
        this.market.dexQuoteLive = feed.dexQuoteLive ? 1 : 0
        this.market.usdySwapSlipBps = feed.usdySwapSlipBps
        this.market.maxLongTvlUsd = toFixed6(feed.dynamicCaps.maxLongTvlUsd)
        this.market.maxShortDebtUsd = toFixed6(feed.dynamicCaps.maxShortDebtUsd)
        this.market.maxSingleDepositUsd = toFixed6(feed.dynamicCaps.maxSingleDepositUsd)
        this.market.oracleUpdatedTs = nowSec
        this.market.priceUpdateCount += 1n
        if (
          effectivePriceE6 !== prevPriceE6 ||
          effectiveDexE6 !== prevDexE6 ||
          this.market.priceUpdateCount % 10n === 0n
        ) {
          this.pushEvent({
            kind: "publish_price",
            summary: `Stream tick #${this.market.priceUpdateCount}: ${this.cfg.symbol} $${shockedUsd.toFixed(2)} · USDY $${feed.usdyUsd.toFixed(4)} · Jup $${shockedDexUsd.toFixed(2)} (${feed.dexImpactBps} bps)`
          })
        }
      }

      this.recordTick(feed, shockedUsd, shockedDexUsd)
      await this.runMaintenance(nowSec)
      this.emit()
    } finally {
      this.busy = false
    }
  }

  private async runMaintenance(nowSec: bigint): Promise<void> {
    if (this.autoRebalance) {
      const longPlan = computeLongRebalance(this.market)
      if (longPlan.kind !== "none") {
        let txSignature: string | undefined
        if (this.bridge) {
          txSignature = await this.bridge.rebalanceLong()
          this.market = await this.bridge.fetchMarket()
        } else {
          applyLongRebalance(this.market)
        }
        const summary =
          longPlan.kind === "sell_rwa_for_usdc"
            ? `Long Pooled Deleveraging: sold ${toNum(longPlan.rwaAmount).toFixed(2)} ${this.cfg.tokens.rwa.symbol} -> +$${toNum(longPlan.usdcAmount).toFixed(0)} USDC buffer`
            : `Long Re-lever: spent $${toNum(longPlan.usdcAmount).toFixed(0)} USDC -> +${toNum(longPlan.rwaAmount).toFixed(2)} ${this.cfg.tokens.rwa.symbol}`
        this.pushEvent({ kind: "rebalance_long", summary, txSignature })
      }

      // DEX-first routing: only prefer Internal Settlement when live DEX impact exceeds 200 bps stress threshold!
      const preferInternal = this.market.dexImpactBps > DEX_STRESS_IMPACT_BPS
      const shortPlan = computeShortRebalance(this.market, preferInternal)
      if (shortPlan.kind !== "none") {
        let txSignature: string | undefined
        if (this.bridge) {
          txSignature = await this.bridge.rebalanceShort(preferInternal)
          this.market = await this.bridge.fetchMarket()
        } else {
          applyShortRebalance(this.market, preferInternal)
        }
        if (shortPlan.kind === "internal_usdc_settle") {
          const effFee = Number(effectiveInternalSettleFeeBps(this.market))
          this.pushEvent({
            kind: "internal_settle",
            txSignature,
            summary: `Internal Settlement (${effFee} bps Jupiter-matched fee): repaid ${toNum(shortPlan.rwaDebtRepaid).toFixed(2)} ${this.cfg.tokens.rwa.symbol} -> +$${toNum(shortPlan.usdcToLongBuffer).toFixed(0)} to Long Buffer (+$${toNum(shortPlan.feeToLongPool).toFixed(1)} compensation)`
          })
        } else {
          const summary =
            shortPlan.kind === "buy_rwa_to_cover"
              ? `Short Stage-1 Cover: spent $${toNum(shortPlan.usdcValue).toFixed(0)} USDY -> repaid ${toNum(shortPlan.rwaAmount).toFixed(2)} ${this.cfg.tokens.rwa.symbol}`
              : `Short Calm Re-lever: borrowed ${toNum(shortPlan.rwaAmount).toFixed(2)} ${this.cfg.tokens.rwa.symbol} -> +$${toNum(shortPlan.usdcValue).toFixed(0)} USDY`
          this.pushEvent({ kind: "rebalance_short", summary, txSignature })
        }
      }
    }

    if (nowSec - this.market.lastCarryTs >= 60n) {
      if (this.bridge) {
        const sig = await this.bridge.accrueCarry()
        this.market = await this.bridge.fetchMarket()
        this.pushEvent({
          kind: "accrue_carry",
          txSignature: sig,
          summary: `Accrued real htUSD Senior & mUSDC Mezzanine yield indices`
        })
      } else {
        const acc = applyAccrueCarry(this.market, nowSec)
        if (acc.shortCarryUsd > 0n || acc.longFeeUsd > 0n) {
          this.pushEvent({
            kind: "accrue_carry",
            summary: `Yield accrued: Long fee $${toNum(acc.longFeeUsd).toFixed(4)} + Short carry $${toNum(acc.shortCarryUsd).toFixed(4)} -> htUSD index ${toNum(this.market.seniorIndexE6).toFixed(6)} · mUSDC index ${toNum(this.market.mezzIndexE6).toFixed(6)}`
          })
        }
      }
    }
  }

  async setShock(pct: number): Promise<void> {
    this.shockPct = Math.max(-50, Math.min(80, pct))
    await this.tick()
  }

  setConfig(opts: { autoRebalance?: boolean }): void {
    if (typeof opts.autoRebalance === "boolean") {
      this.autoRebalance = opts.autoRebalance
      this.emit()
    }
  }

  async runAction(req: MarketActionRequest): Promise<void> {
    const nowSec = BigInt(Math.floor(Date.now() / 1000))
    if (req.type === "reset") {
      if (this.bridge) {
        throw new Error("Reset is only available in local-sim mode")
      }
      this.shockPct = 0
      this.market = createInitialMarketFromLiveData({
        ...simSeed(this.cfg),
        rwaPriceE6: this.lastFeed.rwaPriceE6,
        usdyPriceE6: this.lastFeed.usdyPriceE6,
        dexPriceE6: this.lastFeed.dexPriceE6,
        dexImpactBps: BigInt(this.lastFeed.dexImpactBps),
        dexQuoteLive: this.lastFeed.dexQuoteLive,
        usdySwapSlipBps: this.lastFeed.usdySwapSlipBps,
        maxLongTvlUsd: toFixed6(this.lastFeed.dynamicCaps.maxLongTvlUsd),
        maxShortDebtUsd: toFixed6(this.lastFeed.dynamicCaps.maxShortDebtUsd),
        maxSingleDepositUsd: toFixed6(this.lastFeed.dynamicCaps.maxSingleDepositUsd),
        ewmaVarE12: this.initialEwmaVarE12,
        nowSec
      })
      this.paper = createPaperPortfolio(this.market)
      this.pushEvent({
        kind: "reset",
        summary: `Reset live paper-trade market @ ${this.cfg.symbol} $${this.lastFeed.rwaUsd.toFixed(2)}, USDY $${this.lastFeed.usdyUsd.toFixed(4)} (150% Long / 175% Short 2.0x)`
      })
      this.emit()
      return
    }

    const rawAmount = toFixed6(req.amount)
    if (rawAmount <= 0n) throw new Error("Amount must be greater than zero")

    let txSignature: string | undefined
    let summary = ""

    if (this.bridge) {
      txSignature = await this.bridge.runUserAction(req.type, rawAmount)
      this.market = await this.bridge.fetchMarket()
      summary = `${req.type} (${req.amount.toFixed(2)}) confirmed on-chain`
    } else {
      // Mirrors the program: user actions reject a price older than `maxStalenessSecs`.
      if (nowSec - this.market.oracleUpdatedTs > this.market.maxStalenessSecs) {
        throw new Error("Oracle price is stale")
      }
      switch (req.type) {
        case "mint_senior": {
          const shares = applyMintSenior(this.market, rawAmount)
          summary = `Deposited ${req.amount.toFixed(2)} ${this.cfg.tokens.rwa.symbol} -> minted ${toNum(shares).toFixed(2)} htUSD @ $${toNum(this.market.seniorIndexE6).toFixed(4)}`
          break
        }
        case "redeem_senior": {
          const { recalledRwa } = applyRedeemSenior(this.market, rawAmount)
          summary =
            recalledRwa > 0n
              ? `Redeemed ${req.amount.toFixed(2)} htUSD (Forced Short Recall: ${toNum(recalledRwa).toFixed(2)} ${this.cfg.tokens.rwa.symbol})`
              : `Redeemed ${req.amount.toFixed(2)} htUSD @ $${toNum(this.market.seniorIndexE6).toFixed(4)}`
          break
        }
        case "mint_long": {
          const shares = applyMintLong(this.market, rawAmount)
          summary = `Deposited ${req.amount.toFixed(2)} ${this.cfg.tokens.rwa.symbol} -> minted ${toNum(shares).toFixed(2)} ${this.cfg.tokens.long.symbol}`
          break
        }
        case "redeem_long": {
          const rwaOut = applyRedeemLong(this.market, rawAmount)
          summary = `Burned ${req.amount.toFixed(2)} ${this.cfg.tokens.long.symbol} -> ${toNum(rwaOut).toFixed(3)} ${this.cfg.tokens.rwa.symbol}`
          break
        }
        case "open_short": {
          const res = applyOpenShort(this.market, rawAmount)
          summary = `Posted $${req.amount.toFixed(0)} USDC -> borrowed ${toNum(res.borrowedRwa).toFixed(2)} ${this.cfg.tokens.rwa.symbol} & minted ${toNum(res.shares).toFixed(2)} ${this.cfg.tokens.short.symbol} (into USDY)`
          break
        }
        case "close_short": {
          const res = applyCloseShort(this.market, rawAmount)
          summary = `Closed ${req.amount.toFixed(2)} ${this.cfg.tokens.short.symbol} -> repaid ${toNum(res.repaidRwa).toFixed(2)} ${this.cfg.tokens.rwa.symbol} & returned $${toNum(res.payoutUsd).toFixed(2)}`
          break
        }
        case "deposit_mezz": {
          const shares = applyDepositMezz(this.market, rawAmount)
          summary = `Deposited $${req.amount.toFixed(0)} USDC -> minted ${toNum(shares).toFixed(2)} mUSDC Mezzanine`
          break
        }
        case "withdraw_mezz": {
          const usdOut = applyWithdrawMezz(this.market, rawAmount)
          summary = `Burned ${req.amount.toFixed(2)} mUSDC -> withdrew $${toNum(usdOut).toFixed(2)} USDC`
          break
        }
      }
    }

    this.pushEvent({ kind: req.type, summary, txSignature })
    await this.runMaintenance(nowSec)
    this.emit()
  }

  getSnapshot() {
    const m = this.market
    const totalRwa = longTotalRwa(m)
    const longTvl = longTvlUsd(m)
    const srLiab = seniorLiabilityUsd(m)
    const longEquity = longTvl > srLiab ? longTvl - srLiab : 0n
    const shortDebtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
    const shortJrEquity = shortJuniorEquityUsd(m)
    const maxBorrowRwa = (totalRwa * m.shortBorrowCapBps) / 10_000n
    const vaultUsd = shortVaultUsd(m)
    const mezzLiab = mezzLiabilityUsd(m)
    const divBps = Number(oracleDexDivergenceBps(m))

    // Mark-to-market live Paper Trade portfolio ($10k per tranche at boot)
    const htVal = this.paper.htUsdShares * toNum(m.seniorIndexE6)
    const longVal = this.paper.longJuniorShares * toNum(longJuniorNavE6(m))
    const mezzVal = this.paper.mezzShares * toNum(m.mezzIndexE6)
    const shortVal = this.paper.shortJuniorShares * toNum(shortJuniorNavE6(m))

    return {
      mode: this.bridge ? "onchain" : "paper-live",
      marketAddress: this.bridge ? String(this.bridge.marketAddress) : "live-paper-trade-pda",
      autoRebalance: this.autoRebalance,
      shockPct: this.shockPct,
      asset: {
        symbol: this.cfg.symbol,
        name: this.cfg.name,
        rwaToken: this.cfg.tokens.rwa.symbol,
        longToken: this.cfg.tokens.long.symbol,
        shortToken: this.cfg.tokens.short.symbol
      },
      coingecko: {
        coinId: this.cfg.coingeckoId,
        priceUsd: this.lastFeed.rwaUsd,
        usdyUsd: this.lastFeed.usdyUsd,
        goldUsd: this.lastFeed.goldUsd,
        dexPriceUsd: this.lastFeed.dexPriceUsd,
        dexImpactBps: this.lastFeed.dexImpactBps,
        oracleVsDexSpreadBps: divBps,
        staleGuardOk: this.lastFeed.dexQuoteLive && divBps <= Number(m.maxOracleDevBps),
        dexQuoteLive: this.lastFeed.dexQuoteLive,
        usdySwapSlipBps: this.lastFeed.usdySwapSlipBps,
        source: this.lastFeed.source,
        fetchedAt: this.lastFeed.fetchedAt
      },
      oracle: {
        priceUsd: toNum(m.oraclePriceE6),
        usdyPriceUsd: toNum(m.usdyPriceE6),
        dexPriceUsd: toNum(m.dexPriceE6),
        updatedTs: Number(m.oracleUpdatedTs),
        priceUpdateCount: Number(m.priceUpdateCount),
        rebalanceCount: Number(m.rebalanceCount),
        internalSettleCount: Number(m.internalSettleCount),
        recallCount: Number(m.recallCount),
        ewmaAnnVolPct: Number(estimatedAnnVolBps(m.ewmaVarE12)) / 100,
        targetShortLeverage: Number(targetShortLeverageBps(m.ewmaVarE12)) / 10_000
      },
      bands: {
        longTargetCrPct: Number(m.targetCrBps) / 100,
        longLowerCrPct: Number(m.lowerCrBps) / 100,
        longUpperCrPct: Number(m.upperCrBps) / 100,
        shortTargetCrPct: Number(m.shortTargetCrBps) / 100,
        shortLowerCrPct: Number(m.shortLowerCrBps) / 100,
        shortUpperCrPct: Number(m.shortUpperCrBps) / 100,
        circuitBreakerCrPct: Number(m.circuitBreakerCrBps) / 100,
        shortBorrowCapPct: Number(m.shortBorrowCapBps) / 100,
        longLeverageFeeAprPct: Number(m.longLeverageFeeBps) / 100,
        carryAprPct: Number(m.carryRateBps) / 100,
        mezzYieldAprPct: Number(m.mezzYieldBps) / 100,
        effectiveSettleFeeBps: Number(effectiveInternalSettleFeeBps(m))
      },
      dynamicCaps: {
        qMax1PctUsd: this.lastFeed.dynamicCaps.qMax1PctUsd,
        stressHaircutFactor: this.lastFeed.dynamicCaps.stressHaircutFactor,
        safeTradeUsd: this.lastFeed.dynamicCaps.safeTradeUsd,
        maxLongTvlUsd: toNum(m.maxLongTvlUsd),
        maxShortDebtUsd: toNum(m.maxShortDebtUsd),
        maxSingleDepositUsd: toNum(m.maxSingleDepositUsd)
      },
      longPool: {
        rwaSpot: toNum(m.longRwaSpot),
        rwaLent: toNum(m.longRwaLent),
        rwaTotal: toNum(totalRwa),
        usdcBuffer: toNum(m.longUsdcBuffer),
        tvlUsd: toNum(longTvl),
        seniorSupply: toNum(m.seniorSupply),
        seniorIndexUsd: toNum(m.seniorIndexE6),
        seniorLiabilityUsd: toNum(srLiab),
        seniorEstAprPct:
          srLiab > 0n
            ? Number(m.longLeverageFeeBps) / 100 +
              (toNum(shortDebtUsd) / toNum(srLiab)) * (Number(m.carryRateBps) / 100)
            : 0,
        longJuniorSupply: toNum(m.longJuniorSupply),
        longJuniorNavUsd: toNum(longJuniorNavE6(m)),
        effectiveLeverage:
          longEquity > 0n ? toNum(rwaToUsd(totalRwa, m.oraclePriceE6)) / toNum(longEquity) : 0,
        crPct: crPct(longEffectiveCrBps(m)),
        accruedCarryUsdc: toNum(m.accruedCarryUsdc)
      },
      shortPool: {
        usdyShares: toNum(m.shortUsdyShares),
        usdcVault: toNum(vaultUsd),
        rwaDebt: toNum(m.shortRwaDebt),
        rwaDebtUsd: toNum(shortDebtUsd),
        mezzSupply: toNum(m.shortMezzSupply),
        mezzIndexUsd: toNum(m.mezzIndexE6),
        mezzLiabilityUsd: toNum(mezzLiab),
        equityUsd: toNum(shortJrEquity),
        shortJuniorSupply: toNum(m.shortJuniorSupply),
        shortJuniorNavUsd: toNum(shortJuniorNavE6(m)),
        effectiveLeverage: Number(shortJuniorLeverageBps(m)) / 10_000,
        crPct: crPct(shortCrBps(m)),
        borrowCapRwa: toNum(maxBorrowRwa),
        remainingBorrowRwa: toNum(remainingShortBorrowCapacity(m)),
        borrowUtilizationPct:
          maxBorrowRwa > 0n ? (Number(m.longRwaLent) / Number(maxBorrowRwa)) * 100 : 0
      },
      paperTrade: {
        startedAt: this.paper.startedAt,
        entryRwaUsd: this.paper.entryRwaUsd,
        rwaReturnPct: ((toNum(m.oraclePriceE6) / this.paper.entryRwaUsd) - 1) * 100,
        positions: {
          senior: { valueUsd: htVal, pnlPct: (htVal / 10_000 - 1) * 100 },
          longJunior: { valueUsd: longVal, pnlPct: (longVal / 10_000 - 1) * 100 },
          mezz: { valueUsd: mezzVal, pnlPct: (mezzVal / 10_000 - 1) * 100 },
          shortJunior: { valueUsd: shortVal, pnlPct: (shortVal / 10_000 - 1) * 100 }
        }
      },
      liquidityDesk: {
        rwaReserve: toNum(m.deskRwaReserve),
        usdcReserve: toNum(m.deskUsdcReserve)
      },
      mints: {
        rwaMint: m.rwaMint,
        usdcMint: m.usdcMint,
        seniorMint: m.seniorMint,
        longMint: m.longMint,
        shortMint: m.shortMint
      },
      priceHistory: this.priceHistory,
      events: this.events
    }
  }
}
