import { fetchReal30dEwmaVarE12, fetchTopPool, type LiveMarketFeeds } from "./coingecko.ts"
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
  checkMezzDeposit,
  computeLongRebalance,
  computeShortCoverTrigger,
  computeShortRebalance,
  createInitialMarketFromLiveData,
  DEX_STRESS_IMPACT_BPS,
  effectiveInternalSettleFeeBps,
  estimatedAnnVolBps,
  longEffectiveCrBps,
  longJuniorNavE6,
  longTotalRwa,
  longTvlUsd,
  mezzDepositCapacityUsd,
  mezzLiabilityUsd,
  mezzNavE6,
  oracleDexDivergenceBps,
  PRICE_SCALE,
  rwaToUsd,
  seniorLiabilityUsd,
  shortCapacityUsd,
  shortCrBps,
  shortJuniorLeverageBps,
  shortJuniorNavE6,
  shortVaultUsd,
  targetShortLeverageBps,
  updateEwmaVar,
  usdToRwa,
  type MarketState,
  type ShortCoverTrigger
} from "./engine.ts"
import type { MarketConfig } from "./marketConfig.ts"
import { tryCreateOnChainBridge, type Chain, type MarketChainInfo, type OnChainBridge } from "./solana.ts"

export type Tranche = "long" | "short" | "senior" | "mezz"
export type Side = "buy" | "sell"

export const SENIOR_TOKEN = "htUSD"
export const MEZZ_TOKEN = "mUSDC"

export interface PriceTick {
  /** Unix seconds. */
  time: number
  rwaUsd: number
  dexPriceUsd: number
}

export interface KeeperEvent {
  id: string
  ts: number
  kind:
    | "publish_price"
    | "rebalance_long"
    | "rebalance_short"
    | "cover_failed"
    | "internal_settle"
    | "accrue_carry"
    | "trade"
  summary: string
  txSignature?: string
}

/** Measured latency and fill breakdown for one event-driven short cover attempt. */
export interface CoverTelemetry {
  id: string
  observedAtMs: number
  detectedAtMs: number
  submittedAtMs: number
  confirmedAtMs: number
  detectMs: number
  submitMs: number
  confirmMs: number
  totalMs: number
  route: "dex" | "internal" | "legacy_rebalance"
  outcome: "filled" | "retried_filled" | "race_lost" | "failed_swap"
  attempts: number
  proposedRwa: number
  filledRwa: number
  usdySpent?: number
  txSignature?: string
  error?: string
}

/** Optional atomic flash-cover executor (`begin_short_cover -> [DEX swap] -> finalize_short_cover`). */
export interface AtomicCoverProposal {
  market: MarketState
  trigger: ShortCoverTrigger
  proposedRwa: bigint
  preferInternal: boolean
  observedAtMs: number
  detectedAtMs: number
}

export interface AtomicCoverResult {
  usdySpent?: bigint
  route: "dex" | "internal"
  submittedAtMs: number
  confirmedAtMs: number
  txSignature: string
}

export type AtomicCoverExecutor = (proposal: AtomicCoverProposal) => Promise<AtomicCoverResult>

/** What a trade did, in raw 6-decimal units: shares gained or burned and USD paid or received. */
export interface Fill {
  shares: bigint
  usd: bigint
  summary: string
  txSignature?: string
}

/** Least seconds between on-chain price publishes (the program rejects prices older than 60s). */
const ONCHAIN_PUBLISH_SECS = BigInt(process.env.ONCHAIN_PUBLISH_SECS ?? "12")

/** Ticks kept per market: a little over an hour at the default 2-second poll. */
const MAX_TICKS = 2_000

function toNum(v: bigint, scale = 1_000_000): number {
  return Number(v) / scale
}

function toFixed6(n: number): bigint {
  return BigInt(Math.max(0, Math.round(n * 1_000_000)))
}

function crPct(bps: bigint | null): number | null {
  return bps === null ? null : Number(bps) / 100
}

/** Runs one market: applies live feeds, rebalances both pools, accrues yield and fills trades. */
export class MarketKeeper {
  readonly cfg: MarketConfig
  /** The RWA's most liquid DEX pool, used for the chart's DEX price history. */
  readonly dexPool: string | undefined
  private readonly bridge: OnChainBridge | undefined
  private readonly coverExecutor: AtomicCoverExecutor | undefined
  private market: MarketState
  private lastFeed: LiveMarketFeeds
  private shockPct = 0
  private publishedShockPct = 0
  private events: KeeperEvent[] = []
  private coverMetrics: CoverTelemetry[] = []
  private ticks: PriceTick[] = []
  private eventSeq = 1
  private lastPublishSec = 0n
  private lastPublishedObservedSec = 0n
  private lastCredit: { ts: number; seniorPerToken: number; leveragedPerToken: number } | null = null
  private lastAccrueSec = BigInt(Math.floor(Date.now() / 1000))

  private constructor(
    cfg: MarketConfig,
    market: MarketState,
    feed: LiveMarketFeeds,
    bridge: OnChainBridge | undefined,
    dexPool: string | undefined,
    coverExecutor?: AtomicCoverExecutor
  ) {
    this.cfg = cfg
    this.dexPool = dexPool
    this.market = market
    this.lastFeed = feed
    this.bridge = bridge
    this.coverExecutor = coverExecutor
    this.lastPublishedObservedSec = market.oracleUpdatedTs
    if (bridge) {
      this.lastPublishSec = market.oracleUpdatedTs
      this.lastAccrueSec = market.lastCarryTs
    }
  }

  static async create(
    cfg: MarketConfig,
    feed: LiveMarketFeeds,
    chain?: Chain,
    coverExecutor?: AtomicCoverExecutor
  ): Promise<MarketKeeper> {
    const [bridge, dexPool] = await Promise.all([
      chain ? tryCreateOnChainBridge(chain, cfg.dex.mint, cfg.marketAddress) : undefined,
      fetchTopPool(cfg.dex.mint).catch(() => undefined)
    ])
    if (chain && !bridge) {
      console.warn(`${cfg.symbol}: no market account on ${chain.cluster}; running it as a paper market`)
    }

    const market = bridge
      ? await bridge.fetchMarket()
      : createInitialMarketFromLiveData({
          seed: {
            longRwa: toFixed6(cfg.seed.longRwa),
            shortBorrowRwa: toFixed6(cfg.seed.shortBorrowRwa),
            deskRwaReserve: toFixed6(cfg.seed.deskRwaReserve),
            deskUsdcReserve: toFixed6(cfg.seed.deskUsdcReserve)
          },
          rwaMint: cfg.dex.mint,
          rwaDecimals: cfg.dex.decimals,
          rwaPriceE6: feed.rwaPriceE6,
          usdyPriceE6: feed.usdyPriceE6,
          dexPriceE6: feed.dexPriceE6,
          dexImpactBps: BigInt(feed.dexImpactBps),
          dexQuoteLive: feed.dexQuoteLive,
          usdySwapSlipBps: feed.usdySwapSlipBps,
          maxLongTvlUsd: toFixed6(feed.dynamicCaps.maxLongTvlUsd),
          maxShortDebtUsd: toFixed6(feed.dynamicCaps.maxShortDebtUsd),
          maxSingleDepositUsd: toFixed6(feed.dynamicCaps.maxSingleDepositUsd),
          ewmaVarE12: (await fetchReal30dEwmaVarE12(cfg.coingeckoId)).ewmaVarE12,
          nowSec: BigInt(Math.floor(Date.now() / 1000))
        })

    const executor = coverExecutor ?? (bridge?.trading && chain?.prepareCover
      ? await chain.prepareCover(bridge.trading, market)
      : undefined)
    const keeper = new MarketKeeper(cfg, market, feed, bridge, dexPool, executor)
    keeper.recordTick(feed, toNum(market.oraclePriceE6), toNum(market.dexPriceE6))
    keeper.pushEvent({
      kind: "publish_price",
      summary: `Live boot (${feed.source}): ${cfg.symbol} $${feed.rwaUsd.toFixed(2)}, DEX mid $${feed.dexPriceUsd.toFixed(2)} (${feed.dexImpactBps} bps $50k impact), vol ${Number(estimatedAnnVolBps(market.ewmaVarE12)) / 100}%`
    })
    return keeper
  }

  private recordTick(feed: LiveMarketFeeds, rwaUsd: number, dexPriceUsd: number): void {
    this.ticks.push({ time: Math.floor(feed.fetchedAt / 1000), rwaUsd, dexPriceUsd })
    if (this.ticks.length > MAX_TICKS) this.ticks.shift()
  }

  private pushEvent(input: Omit<KeeperEvent, "id" | "ts">): void {
    this.events.unshift({ id: `${this.cfg.id}-${this.eventSeq++}`, ts: Date.now(), ...input })
    if (this.events.length > 40) this.events.length = 40
  }

  /** Every tick recorded since boot (oldest first), for building chart history. */
  recordedTicks(): readonly PriceTick[] {
    return this.ticks
  }

  /** Measured latency & outcome log for event-driven cover attempts (newest first). */
  coverHistory(): readonly CoverTelemetry[] {
    return this.coverMetrics
  }

  setShock(pct: number): void {
    this.shockPct = Math.max(-50, Math.min(80, pct))
  }

  /** Projects whether an incoming observation would cross a rebalance band before submitting a tx. */
  private projectsBandCross(
    priceE6: bigint,
    usdyPriceE6: bigint,
    dexE6: bigint,
    impactBps: bigint,
    dexQuoteLive: boolean,
    observedSec: bigint
  ): boolean {
    const projected: MarketState = { ...this.market }
    const elapsed =
      observedSec > projected.oracleUpdatedTs ? observedSec - projected.oracleUpdatedTs : 1n
    projected.ewmaVarE12 = updateEwmaVar(projected.ewmaVarE12, projected.oraclePriceE6, priceE6, elapsed)
    projected.oraclePriceE6 = priceE6
    projected.usdyPriceE6 = usdyPriceE6
    projected.dexPriceE6 = dexQuoteLive ? dexE6 : 0n
    projected.dexImpactBps = impactBps
    projected.dexQuoteLive = dexQuoteLive ? 1 : 0
    return (
      computeShortCoverTrigger(projected) !== null || computeLongRebalance(projected).kind !== "none"
    )
  }

  /**
   * Publishes a fresh source observation into the market, then immediately triggers maintenance.
   * Repeatedly receiving a cached observation (`observedAt` unchanged) will NOT re-publish or
   * refresh staleness; conversely, a fresh observation that crosses a leverage/CR band bypasses
   * the routine publish throttle so the keeper reacts immediately.
   */
  async applyFeed(feed: LiveMarketFeeds): Promise<void> {
    this.lastFeed = feed
    const shockPct = this.shockPct
    const shockChanged = shockPct !== this.publishedShockPct
    const shock = 1 + shockPct / 100
    const shockedUsd = feed.rwaUsd * shock
    const shockedDexUsd = feed.dexQuoteLive ? feed.dexPriceUsd * shock : 0
    const priceE6 = toFixed6(shockedUsd) || 1n
    const dexE6 = feed.dexQuoteLive ? toFixed6(shockedDexUsd) : 0n
    const impactBps = BigInt(feed.dexImpactBps)
    const nowMs = Date.now()
    const nowSec = BigInt(Math.floor(nowMs / 1000))
    // Applying or clearing a demo override generates one synthetic tick. Holding it
    // must not keep refreshing a cached price. The program still enforces monotonic time.
    const observedAtMs = shockChanged ? nowMs : (feed.observedAt ?? feed.fetchedAt)
    const effectiveObsSec = BigInt(Math.floor(observedAtMs / 1000))
    const isFreshObservation = effectiveObsSec > this.lastPublishedObservedSec

    const bandCrossed =
      isFreshObservation &&
      this.projectsBandCross(priceE6, feed.usdyPriceE6, dexE6, impactBps, feed.dexQuoteLive, effectiveObsSec)
    const detectedAtMs = bandCrossed ? Date.now() : nowMs

    if (this.bridge) {
      // Event-driven: publish immediately on a fresh band-crossing observation; otherwise obey
      // the routine publish cadence, and NEVER re-publish a cached observation to fake freshness.
      const shouldPublish =
        isFreshObservation && (shockChanged || bandCrossed || nowSec - this.lastPublishSec >= ONCHAIN_PUBLISH_SECS)
      if (shouldPublish) {
        const sig = await this.bridge.publishPrice(
          priceE6,
          feed.usdyPriceE6,
          dexE6,
          impactBps,
          feed.dexQuoteLive,
          feed.usdySwapSlipBps,
          effectiveObsSec
        )
        this.publishedShockPct = shockPct
        this.lastPublishSec = nowSec
        this.lastPublishedObservedSec = effectiveObsSec
        this.pushEvent({
          kind: "publish_price",
          txSignature: sig,
          summary: `Published ${this.cfg.symbol} $${shockedUsd.toFixed(2)} · DEX $${shockedDexUsd.toFixed(2)} (${feed.dexImpactBps} bps)${bandCrossed ? " [event-triggered]" : ""}`
        })
      }
      this.market = await this.bridge.fetchMarket()
    } else if (isFreshObservation) {
      const m = this.market
      const elapsed =
        effectiveObsSec > m.oracleUpdatedTs ? effectiveObsSec - m.oracleUpdatedTs : 1n
      m.ewmaVarE12 = updateEwmaVar(m.ewmaVarE12, m.oraclePriceE6, priceE6, elapsed)
      m.oraclePriceE6 = priceE6
      m.usdyPriceE6 = feed.usdyPriceE6
      m.dexPriceE6 = dexE6
      m.dexImpactBps = impactBps
      m.dexQuoteLive = feed.dexQuoteLive ? 1 : 0
      m.usdySwapSlipBps = feed.usdySwapSlipBps
      m.maxLongTvlUsd = toFixed6(feed.dynamicCaps.maxLongTvlUsd)
      m.maxShortDebtUsd = toFixed6(feed.dynamicCaps.maxShortDebtUsd)
      m.maxSingleDepositUsd = toFixed6(feed.dynamicCaps.maxSingleDepositUsd)
      m.oracleUpdatedTs = effectiveObsSec
      m.oracleUpdatedSlot = BigInt(Math.floor(nowMs / 400))
      m.priceUpdateCount += 1n
      this.publishedShockPct = shockPct
      this.lastPublishedObservedSec = effectiveObsSec
    }

    this.recordTick(feed, shockedUsd, shockedDexUsd)
    await this.runMaintenance(nowSec, observedAtMs, detectedAtMs)
  }

  private recordCoverMetric(m: Omit<CoverTelemetry, "id">): void {
    this.coverMetrics.unshift({ id: `${this.cfg.id}-cov-${this.eventSeq++}`, ...m })
    if (this.coverMetrics.length > 40) this.coverMetrics.length = 40
  }

  private async runMaintenance(
    nowSec: bigint,
    observedAtMs = Date.now(),
    detectedAtMs = Date.now()
  ): Promise<void> {
    const rwa = this.cfg.tokens.rwa.symbol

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
          ? `Long pool deleveraged: sold ${toNum(longPlan.rwaAmount).toFixed(2)} ${rwa} for $${toNum(longPlan.usdcAmount).toFixed(0)}`
          : `Long pool re-levered: bought ${toNum(longPlan.rwaAmount).toFixed(2)} ${rwa} with $${toNum(longPlan.usdcAmount).toFixed(0)}`
      this.pushEvent({ kind: "rebalance_long", summary, txSignature })
    }

    // Event-driven atomic flash cover path when an executor is configured on-chain:
    // handles partial-size retries on shallow liquidity, venue outage failure isolation, and
    // competing-keeper `RebalanceNotNeeded` races cleanly while leaving `publish_price` intact.
    const preferInternal = this.market.dexImpactBps > DEX_STRESS_IMPACT_BPS
    const trigger = computeShortCoverTrigger(this.market)
    if (trigger && this.bridge && this.coverExecutor) {
      const debtBefore = this.market.shortRwaDebt
      const internalFirst = preferInternal && trigger.internalAllowed
      const proposals = [{ rwa: trigger.maxRwaToCover, internal: internalFirst }]
      if (internalFirst) proposals.push({ rwa: trigger.maxRwaToCover, internal: false })
      if (trigger.maxRwaToCover / 2n > 0n) {
        proposals.push({ rwa: trigger.maxRwaToCover / 2n, internal: false })
      }
      if (trigger.internalAllowed && !preferInternal) {
        proposals.push({ rwa: trigger.maxRwaToCover, internal: true })
      }

      let attempts = 0
      let confirmed: AtomicCoverResult | undefined
      let settled = false
      let lastErr = ""
      let lastSubmitMs = Date.now()
      for (const prop of proposals) {
        attempts += 1
        lastSubmitMs = Date.now()
        try {
          const res = await this.coverExecutor({
            market: this.market,
            trigger,
            proposedRwa: prop.rwa,
            preferInternal: prop.internal,
            observedAtMs,
            detectedAtMs
          })
          // A failed refresh after confirmation must never cause a second submission.
          confirmed = res
          this.market = await this.bridge.fetchMarket()
          const filledRwa = debtBefore > this.market.shortRwaDebt ? debtBefore - this.market.shortRwaDebt : 0n
          this.recordCoverMetric({
            observedAtMs,
            detectedAtMs,
            submittedAtMs: res.submittedAtMs,
            confirmedAtMs: res.confirmedAtMs,
            detectMs: Math.max(0, detectedAtMs - observedAtMs),
            submitMs: Math.max(0, res.submittedAtMs - detectedAtMs),
            confirmMs: Math.max(0, res.confirmedAtMs - res.submittedAtMs),
            totalMs: Math.max(0, res.confirmedAtMs - observedAtMs),
            route: res.route,
            outcome: attempts === 1 ? "filled" : "retried_filled",
            attempts,
            proposedRwa: toNum(prop.rwa),
            filledRwa: toNum(filledRwa),
            usdySpent: res.usdySpent === undefined ? undefined : toNum(res.usdySpent),
            txSignature: res.txSignature
          })
          this.pushEvent({
            kind: res.route === "internal" ? "internal_settle" : "rebalance_short",
            txSignature: res.txSignature,
            summary: `Atomic short cover (${res.route === "internal" ? "USDC settlement" : "stock return"}) repaid ${toNum(filledRwa).toFixed(4)} ${rwa} in ${Math.max(0, res.confirmedAtMs - observedAtMs)}ms`
          })
          settled = true
          break
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (confirmed) {
            this.pushEvent({
              kind: "rebalance_short", txSignature: confirmed.txSignature,
              summary: "Atomic cover confirmed. Waiting for a market refresh."
            })
            return
          }
          lastErr = msg
          // Competing keeper already restored the band: refresh and stop retrying.
          if (/already balanced|RebalanceNotNeeded|6009|0x1779/i.test(msg)) {
            this.market = await this.bridge.fetchMarket()
            const nowDone = Date.now()
            this.recordCoverMetric({
              observedAtMs,
              detectedAtMs,
              submittedAtMs: lastSubmitMs,
              confirmedAtMs: nowDone,
              detectMs: Math.max(0, detectedAtMs - observedAtMs),
              submitMs: Math.max(0, lastSubmitMs - detectedAtMs),
              confirmMs: Math.max(0, nowDone - lastSubmitMs),
              totalMs: Math.max(0, nowDone - observedAtMs),
              route: prop.internal ? "internal" : "dex",
              outcome: "race_lost",
              attempts,
              proposedRwa: toNum(prop.rwa),
              filledRwa: 0,
              error: msg
            })
            settled = true
            break
          }
        }
      }
      if (!settled) {
        this.pushEvent({ kind: "cover_failed", summary: `Atomic cover unconfirmed after ${attempts} attempts. ${lastErr}` })
        this.market = await this.bridge.fetchMarket()
        const nowDone = Date.now()
        this.recordCoverMetric({
          observedAtMs,
          detectedAtMs,
          submittedAtMs: lastSubmitMs,
          confirmedAtMs: nowDone,
          detectMs: Math.max(0, detectedAtMs - observedAtMs),
          submitMs: Math.max(0, lastSubmitMs - detectedAtMs),
          confirmMs: Math.max(0, nowDone - lastSubmitMs),
          totalMs: Math.max(0, nowDone - observedAtMs),
          route: proposals.at(-1)!.internal ? "internal" : "dex",
          outcome: "failed_swap",
          attempts,
          proposedRwa: toNum(proposals.at(-1)!.rwa),
          filledRwa: 0,
          error: lastErr
        })
      }
    } else {
      // DEX-first routing: only prefer Internal Settlement when live DEX impact exceeds the stress threshold.
      const shortPlan = computeShortRebalance(this.market, preferInternal)
      // Never substitute a bookkeeping cover for a failed or unavailable atomic trade.
      const bookAllowed = !this.bridge || !this.coverExecutor || shortPlan.kind === "borrow_and_sell_to_relever"
      if (shortPlan.kind !== "none" && bookAllowed) {
        let txSignature: string | undefined
        const submittedAtMs = Date.now()
        if (this.bridge) {
          txSignature = await this.bridge.rebalanceShort(preferInternal)
          this.market = await this.bridge.fetchMarket()
        } else {
          applyShortRebalance(this.market, preferInternal)
        }
        const confirmedAtMs = Date.now()
        const covered =
          shortPlan.kind === "internal_usdc_settle"
            ? shortPlan.rwaDebtRepaid
            : shortPlan.kind === "buy_rwa_to_cover"
              ? shortPlan.rwaAmount
              : 0n
        if (covered > 0n) {
          this.recordCoverMetric({
            observedAtMs,
            detectedAtMs,
            submittedAtMs,
            confirmedAtMs,
            detectMs: Math.max(0, detectedAtMs - observedAtMs),
            submitMs: Math.max(0, submittedAtMs - detectedAtMs),
            confirmMs: Math.max(0, confirmedAtMs - submittedAtMs),
            totalMs: Math.max(0, confirmedAtMs - observedAtMs),
            route: "legacy_rebalance",
            outcome: "filled",
            attempts: 1,
            proposedRwa: toNum(covered),
            filledRwa: toNum(covered),
            txSignature
          })
        }
        if (shortPlan.kind === "internal_usdc_settle") {
          this.pushEvent({
            kind: "internal_settle",
            txSignature,
            summary: `Short pool settled internally: repaid ${toNum(shortPlan.rwaDebtRepaid).toFixed(2)} ${rwa}, $${toNum(shortPlan.usdcToLongBuffer).toFixed(0)} to the long pool (${Number(effectiveInternalSettleFeeBps(this.market))} bps fee)`
          })
        } else {
          const summary =
            shortPlan.kind === "buy_rwa_to_cover"
              ? `Short pool covered: repaid ${toNum(shortPlan.rwaAmount).toFixed(2)} ${rwa} with $${toNum(shortPlan.usdcValue).toFixed(0)}`
              : `Short pool re-levered: borrowed ${toNum(shortPlan.rwaAmount).toFixed(2)} ${rwa} for $${toNum(shortPlan.usdcValue).toFixed(0)}`
          this.pushEvent({ kind: "rebalance_short", summary, txSignature })
        }
      }
    }

    // On-chain timestamps follow the cluster clock, which can lag wall time, so the bridge paces
    // accruals by its own clock rather than by the account's `lastCarryTs`.
    const lastCarry = this.bridge ? this.lastAccrueSec : this.market.lastCarryTs
    if (nowSec - lastCarry >= 60n) {
      const { seniorIndexE6, mezzIndexE6 } = this.market
      let txSignature: string | undefined
      if (this.bridge) {
        txSignature = await this.bridge.accrueCarry()
        this.market = await this.bridge.fetchMarket()
        this.lastAccrueSec = nowSec
      } else {
        applyAccrueCarry(this.market, nowSec)
      }
      // Report credited index changes, including truncation and caps, rather than projected APR.
      const senior = toNum(this.market.seniorIndexE6 - seniorIndexE6)
      const leveraged = toNum(this.market.mezzIndexE6 - mezzIndexE6)
      if (senior > 0 || leveraged > 0) {
        this.lastCredit = { ts: Date.now(), seniorPerToken: senior, leveragedPerToken: leveraged }
        this.pushEvent({
          kind: "accrue_carry", txSignature,
          summary: `Per token · Senior +$${senior.toFixed(6)} · Leveraged Earn +$${leveraged.toFixed(6)}`
        })
      }
    }
  }

  /** The market's on-chain accounts when users can swap against it with a wallet. */
  get trading(): MarketChainInfo | undefined {
    return this.bridge?.trading
  }

  /** Re-reads the on-chain account, e.g. right after a user's swap confirms. */
  async refresh(): Promise<void> {
    if (this.bridge) this.market = await this.bridge.fetchMarket()
  }

  /** USD value of one share of a tranche, in 6-decimal fixed point. */
  navE6(tranche: Tranche): bigint {
    const m = this.market
    switch (tranche) {
      case "long":
        return longJuniorNavE6(m)
      case "short":
        return shortJuniorNavE6(m)
      case "senior":
        return m.seniorIndexE6
      case "mezz":
        return mezzNavE6(m)
    }
  }

  shortCapacityUsd(): bigint {
    return shortCapacityUsd(this.market)
  }

  checkMezzDeposit(amount: bigint): void {
    checkMezzDeposit(this.market, amount)
  }

  tokenOf(tranche: Tranche): string {
    switch (tranche) {
      case "long":
        return this.cfg.tokens.long.symbol
      case "short":
        return this.cfg.tokens.short.symbol
      case "senior":
        return SENIOR_TOKEN
      case "mezz":
        return MEZZ_TOKEN
    }
  }

  private supplyOf(tranche: Tranche): bigint {
    const m = this.market
    switch (tranche) {
      case "long":
        return m.longJuniorSupply
      case "short":
        return m.shortJuniorSupply
      case "senior":
        return m.seniorSupply
      case "mezz":
        return m.shortMezzSupply
    }
  }

  /**
   * Fills a trade against the pools. A buy spends `amount` USD and returns the shares minted;
   * a sell burns `amount` shares and returns the USD paid out.
   */
  async trade(tranche: Tranche, side: Side, amount: bigint): Promise<Fill> {
    if (amount <= 0n) throw new Error("Amount must be greater than zero")
    const m = this.market
    const nowSec = BigInt(Math.floor(Date.now() / 1000))
    const token = this.tokenOf(tranche)
    let fill: Fill

    if (this.bridge) {
      // The program takes RWA units for long and senior mints, and USD for short and Leveraged Earn.
      const kind = (
        {
          long: ["mint_long", "redeem_long"],
          short: ["open_short", "close_short"],
          senior: ["mint_senior", "redeem_senior"],
          mezz: ["deposit_mezz", "withdraw_mezz"]
        } as const
      )[tranche][side === "buy" ? 0 : 1]
      const takesRwa = side === "buy" && (tranche === "long" || tranche === "senior")
      const navBefore = this.navE6(tranche)
      const supplyBefore = this.supplyOf(tranche)
      const txSignature = await this.bridge.runUserAction(
        kind,
        takesRwa ? usdToRwa(amount, m.oraclePriceE6) : amount
      )
      this.market = await this.bridge.fetchMarket()
      const supplyAfter = this.supplyOf(tranche)
      fill =
        side === "buy"
          ? { shares: supplyAfter - supplyBefore, usd: amount, summary: "", txSignature }
          : { shares: amount, usd: (amount * navBefore) / PRICE_SCALE, summary: "", txSignature }
    } else {
      // Mirrors the program: user actions reject a price older than `maxStalenessSlots` (~150 slots ≈ 60s).
      const nowSlot = BigInt(Math.floor(Date.now() / 400))
      if (nowSlot - m.oracleUpdatedSlot > m.maxStalenessSlots) {
        throw new Error("Oracle price is stale")
      }
      if (side === "buy") {
        let shares: bigint
        switch (tranche) {
          case "long":
            shares = applyMintLong(m, usdToRwa(amount, m.oraclePriceE6))
            break
          case "senior":
            shares = applyMintSenior(m, usdToRwa(amount, m.oraclePriceE6))
            break
          case "short":
            shares = applyOpenShort(m, amount).shares
            break
          case "mezz":
            shares = applyDepositMezz(m, amount)
            break
        }
        fill = { shares, usd: amount, summary: "" }
      } else {
        let usd: bigint
        switch (tranche) {
          case "long":
            usd = rwaToUsd(applyRedeemLong(m, amount), m.oraclePriceE6)
            break
          case "senior":
            usd = applyRedeemSenior(m, amount).payoutUsd
            break
          case "short":
            usd = applyCloseShort(m, amount).payoutUsd
            break
          case "mezz":
            usd = applyWithdrawMezz(m, amount)
            break
        }
        fill = { shares: amount, usd, summary: "" }
      }
    }

    fill.summary =
      side === "buy"
        ? `Bought ${toNum(fill.shares).toFixed(2)} ${token} for $${toNum(fill.usd).toFixed(2)}`
        : `Sold ${toNum(fill.shares).toFixed(2)} ${token} for $${toNum(fill.usd).toFixed(2)}`
    this.pushEvent({ kind: "trade", summary: fill.summary, txSignature: fill.txSignature })
    await this.runMaintenance(nowSec)
    return fill
  }

  getSnapshot() {
    const m = this.market
    const totalRwa = longTotalRwa(m)
    const longTvl = longTvlUsd(m)
    const srLiab = seniorLiabilityUsd(m)
    const longEquity = longTvl > srLiab ? longTvl - srLiab : 0n
    const shortDebtUsd = rwaToUsd(m.shortRwaDebt, m.oraclePriceE6)
    const maxBorrowRwa = (totalRwa * m.shortBorrowCapBps) / 10_000n

    return {
      id: this.cfg.id,
      mode: this.bridge ? ("onchain" as const) : ("paper" as const),
      /** True when trades are real swaps signed by the user's wallet. */
      walletTrading: this.bridge?.trading !== undefined,
      symbol: this.cfg.symbol,
      name: this.cfg.name,
      rwaToken: this.cfg.tokens.rwa.symbol,
      price: {
        oracleUsd: toNum(m.oraclePriceE6),
        dexUsd: toNum(m.dexPriceE6),
        dexImpactBps: this.lastFeed.dexImpactBps,
        spreadBps: Number(oracleDexDivergenceBps(m)),
        dexQuoteLive: this.lastFeed.dexQuoteLive,
        source: this.lastFeed.source,
        updatedTs: Number(m.oracleUpdatedTs),
        updatedSlot: Number(m.oracleUpdatedSlot),
        shockPct: this.shockPct,
        annVolPct: Number(estimatedAnnVolBps(m.ewmaVarE12)) / 100
      },
      tranches: {
        long: {
          token: this.cfg.tokens.long.symbol,
          navUsd: toNum(longJuniorNavE6(m)),
          leverage:
            longEquity > 0n ? toNum(rwaToUsd(totalRwa, m.oraclePriceE6)) / toNum(longEquity) : 0
        },
        short: {
          token: this.cfg.tokens.short.symbol,
          navUsd: toNum(shortJuniorNavE6(m)),
          leverage: Number(shortJuniorLeverageBps(m)) / 10_000,
          targetLeverage: Number(targetShortLeverageBps(m.ewmaVarE12)) / 10_000
        },
        senior: {
          token: SENIOR_TOKEN,
          navUsd: toNum(m.seniorIndexE6),
          // Leverage fee from long juniors plus the senior share of the short pool's T-bill carry.
          feeAprPct: Number(m.longLeverageFeeBps) / 100,
          carrySharePct: Number(m.carryRateBps) / 100
        },
        mezz: {
          token: MEZZ_TOKEN,
          navUsd: toNum(mezzNavE6(m)),
          carrySharePct: Number(m.mezzYieldBps) / 100
        }
      },
      longPool: {
        crPct: crPct(longEffectiveCrBps(m)),
        lowerCrPct: Number(m.lowerCrBps) / 100,
        targetCrPct: Number(m.targetCrBps) / 100,
        upperCrPct: Number(m.upperCrBps) / 100,
        tvlUsd: toNum(longTvl),
        rwaSpot: toNum(m.longRwaSpot),
        rwaLent: toNum(m.longRwaLent),
        usdcBuffer: toNum(m.longUsdcBuffer),
        seniorLiabilityUsd: toNum(srLiab)
      },
      shortPool: {
        crPct: crPct(shortCrBps(m)),
        lowerCrPct: Number(m.shortLowerCrBps) / 100,
        targetCrPct: Number(m.shortTargetCrBps) / 100,
        upperCrPct: Number(m.shortUpperCrBps) / 100,
        vaultUsd: toNum(shortVaultUsd(m)),
        rwaDebt: toNum(m.shortRwaDebt),
        rwaDebtUsd: toNum(shortDebtUsd),
        mezzLiabilityUsd: toNum(mezzLiabilityUsd(m)),
        earnCapacityUsd: toNum(mezzDepositCapacityUsd(m)),
        shortCapacityUsd: toNum(shortCapacityUsd(m)),
        shortSupply: toNum(m.shortJuniorSupply),
        borrowUtilizationPct:
          maxBorrowRwa > 0n ? (Number(m.longRwaLent) / Number(maxBorrowRwa)) * 100 : 0
      },
      caps: {
        maxTradeUsd: toNum(m.maxSingleDepositUsd),
        maxLongTvlUsd: toNum(m.maxLongTvlUsd),
        maxShortDebtUsd: toNum(m.maxShortDebtUsd)
      },
      /** The latest tick; the chart extends its history with these as they stream in. */
      tick: this.ticks[this.ticks.length - 1]!,
      events: this.events,
      yieldBreakdown: {
        usdyPrice: toNum(m.usdyPriceE6),
        eligibleGainUsd: toNum(rwaToUsd(m.shortUsdyShares,
          m.usdyPriceE6 > m.lastAccruedUsdyPriceE6 ? m.usdyPriceE6 - m.lastAccruedUsdyPriceE6 : 0n)),
        financedUsd: toNum(srLiab > m.longUsdcBuffer ? srLiab - m.longUsdcBuffer : 0n),
        shortSharePct: Number(10_000n - m.carryRateBps - m.mezzYieldBps) / 100,
        lastCredit: this.lastCredit
      },
      coverMode: this.bridge && this.coverExecutor ? "atomic" as const : "book" as const,
      coverMetrics: this.coverMetrics
    }
  }
}

export type MarketSnapshot = ReturnType<MarketKeeper["getSnapshot"]>
