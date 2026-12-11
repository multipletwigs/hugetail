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
  mezzNavE6,
  oracleDexDivergenceBps,
  PRICE_SCALE,
  rwaToUsd,
  seniorLiabilityUsd,
  shortCrBps,
  shortJuniorLeverageBps,
  shortJuniorNavE6,
  shortVaultUsd,
  targetShortLeverageBps,
  updateEwmaVar,
  usdToRwa,
  type MarketState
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
    | "internal_settle"
    | "accrue_carry"
    | "trade"
  summary: string
  txSignature?: string
}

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
  private market: MarketState
  private lastFeed: LiveMarketFeeds
  private shockPct = 0
  private events: KeeperEvent[] = []
  private ticks: PriceTick[] = []
  private eventSeq = 1
  private lastPublishSec = 0n
  private lastAccrueSec = BigInt(Math.floor(Date.now() / 1000))

  private constructor(
    cfg: MarketConfig,
    market: MarketState,
    feed: LiveMarketFeeds,
    bridge: OnChainBridge | undefined,
    dexPool: string | undefined
  ) {
    this.cfg = cfg
    this.dexPool = dexPool
    this.market = market
    this.lastFeed = feed
    this.bridge = bridge
  }

  static async create(cfg: MarketConfig, feed: LiveMarketFeeds, chain?: Chain): Promise<MarketKeeper> {
    const [volSeed, dexPool] = await Promise.all([
      fetchReal30dEwmaVarE12(cfg.coingeckoId),
      fetchTopPool(cfg.dex.mint).catch(() => undefined)
    ])

    const bridge = chain
      ? await tryCreateOnChainBridge(chain, cfg.dex.mint, cfg.marketAddress)
      : undefined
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
          ewmaVarE12: volSeed.ewmaVarE12,
          nowSec: BigInt(Math.floor(Date.now() / 1000))
        })

    const keeper = new MarketKeeper(cfg, market, feed, bridge, dexPool)
    keeper.recordTick(feed, toNum(market.oraclePriceE6), toNum(market.dexPriceE6))
    keeper.pushEvent({
      kind: "publish_price",
      summary: `Live boot (${feed.source}): ${cfg.symbol} $${feed.rwaUsd.toFixed(2)}, Jupiter mid $${feed.dexPriceUsd.toFixed(2)} (${feed.dexImpactBps} bps $50k impact), 30d vol ${volSeed.annVolPct}%`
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

  setShock(pct: number): void {
    this.shockPct = Math.max(-50, Math.min(80, pct))
  }

  /** Publishes a fresh feed into the market, then rebalances and accrues. */
  async applyFeed(feed: LiveMarketFeeds): Promise<void> {
    this.lastFeed = feed
    const shock = 1 + this.shockPct / 100
    const shockedUsd = feed.rwaUsd * shock
    const shockedDexUsd = feed.dexQuoteLive ? feed.dexPriceUsd * shock : 0
    const priceE6 = toFixed6(shockedUsd) || 1n
    const dexE6 = feed.dexQuoteLive ? toFixed6(shockedDexUsd) : 0n
    const impactBps = BigInt(feed.dexImpactBps)
    const nowSec = BigInt(Math.floor(Date.now() / 1000))

    if (this.bridge) {
      // Each publish is a paid transaction, so the on-chain price moves every few seconds, not
      // every poll. The account is still re-read each poll to pick up users' trades.
      if (nowSec - this.lastPublishSec >= ONCHAIN_PUBLISH_SECS) {
        const sig = await this.bridge.publishPrice(
          priceE6,
          feed.usdyPriceE6,
          dexE6,
          impactBps,
          feed.dexQuoteLive,
          feed.usdySwapSlipBps,
          nowSec
        )
        this.lastPublishSec = nowSec
        this.pushEvent({
          kind: "publish_price",
          txSignature: sig,
          summary: `Published ${this.cfg.symbol} $${shockedUsd.toFixed(2)} · Jupiter $${shockedDexUsd.toFixed(2)} (${feed.dexImpactBps} bps)`
        })
      }
      this.market = await this.bridge.fetchMarket()
    } else {
      const m = this.market
      const elapsed = nowSec > m.oracleUpdatedTs ? nowSec - m.oracleUpdatedTs : 86_400n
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
      m.oracleUpdatedTs = nowSec
      m.oracleUpdatedSlot = BigInt(Math.floor(Date.now() / 400))
      m.priceUpdateCount += 1n
    }

    this.recordTick(feed, shockedUsd, shockedDexUsd)
    await this.runMaintenance(nowSec)
  }

  private async runMaintenance(nowSec: bigint): Promise<void> {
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

    // DEX-first routing: only prefer Internal Settlement when live DEX impact exceeds the stress threshold.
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

    // On-chain timestamps follow the cluster clock, which can lag wall time, so the bridge paces
    // accruals by its own clock rather than by the account's `lastCarryTs`.
    const lastCarry = this.bridge ? this.lastAccrueSec : this.market.lastCarryTs
    if (nowSec - lastCarry >= 60n) {
      if (this.bridge) {
        this.lastAccrueSec = nowSec
        const sig = await this.bridge.accrueCarry()
        this.market = await this.bridge.fetchMarket()
        this.pushEvent({
          kind: "accrue_carry",
          txSignature: sig,
          summary: `Accrued ${SENIOR_TOKEN} and ${MEZZ_TOKEN} yield`
        })
      } else {
        const acc = applyAccrueCarry(this.market, nowSec)
        if (acc.seniorIndexDelta > 0n || acc.mezzIndexDelta > 0n) {
          this.pushEvent({
            kind: "accrue_carry",
            summary: `Yield accrued: ${SENIOR_TOKEN} index ${toNum(this.market.seniorIndexE6).toFixed(6)} · ${MEZZ_TOKEN} index ${toNum(this.market.mezzIndexE6).toFixed(6)}`
          })
        }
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
      // The program takes RWA units for long and senior mints, and USD for short and mezzanine.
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
      events: this.events
    }
  }
}

export type MarketSnapshot = ReturnType<MarketKeeper["getSnapshot"]>
