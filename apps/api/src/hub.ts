import { fetchUsdyYield } from "./usdyYield.ts"
import { FeedSource } from "./coingecko.ts"
import { PRICE_SCALE } from "./engine.ts"
import { buildCandles, buildSeries, type RangeKey } from "./history.ts"
import { MarketKeeper, type MarketSnapshot, type Side, type Tranche } from "./keeper.ts"
import type { MarketConfig } from "./marketConfig.ts"
import { ataOf } from "./program.ts"
import { tryCreateChain, type Chain } from "./solana.ts"
import { address, isAddress, type Address } from "@solana/kit"

const TRANCHES: readonly Tranche[] = ["long", "short", "senior", "mezz"]
const STARTING_CASH_E6 = 100_000n * PRICE_SCALE
/** Fake USDC handed out per faucet request, and how long a wallet waits between requests. */
const FAUCET_USDC_E6 = 10_000n * PRICE_SCALE
const FAUCET_COOLDOWN_MS = 60_000
/** How far a fill may fall short of the quote before the swap reverts. */
const BUY_SLIPPAGE_BPS = 100n
const SELL_SLIPPAGE_BPS = 300n

export interface TradeRequest {
  market: string
  tranche: Tranche
  side: Side
  /** USD to spend on a buy; shares to burn on a sell. */
  amount: number
}

interface Position {
  shares: bigint
  /** USD paid for the shares still held. */
  costUsd: bigint
}

function toNum(v: bigint): number {
  return Number(v) / 1_000_000
}

function toE6(n: number): bigint {
  return BigInt(Math.round(n * 1_000_000))
}

/** Owns every market's keeper, the shared price polling and the paper-trading account. */
export class Hub {
  private readonly keepers: Map<string, MarketKeeper>
  private readonly feeds: FeedSource
  private cashE6 = STARTING_CASH_E6
  private positions = new Map<string, Position>()
  private listeners = new Set<(state: HubState) => void>()
  private pollTimer: NodeJS.Timeout | undefined
  private busy = false
  private usdyYield: Awaited<ReturnType<typeof fetchUsdyYield>> | null = null
  private nextYieldFetch = 0

  private readonly chain: Chain | undefined
  private faucetAt = new Map<string, number>()

  private constructor(keepers: MarketKeeper[], feeds: FeedSource, chain: Chain | undefined) {
    this.keepers = new Map(keepers.map((k) => [k.cfg.id, k]))
    this.feeds = feeds
    this.chain = chain
  }

  static async create(cfgs: MarketConfig[]): Promise<Hub> {
    const feeds = new FeedSource(cfgs)
    const first = await feeds.poll()
    const chain = await tryCreateChain()
    const keepers = await Promise.all(
      cfgs.map((cfg) => MarketKeeper.create(cfg, first.get(cfg.id)!, chain))
    )
    return new Hub(keepers, feeds, chain)
  }

  /** Chart series for one market, or undefined for an unknown market. */
  async history(id: string, range: RangeKey) {
    const keeper = this.keepers.get(id)
    if (!keeper) return undefined
    return buildSeries(keeper.cfg.coingeckoId, keeper.dexPool, range, keeper.recordedTicks())
  }

  /** OHLC candles for one market, or undefined for an unknown market. */
  async candles(id: string, range: RangeKey) {
    const keeper = this.keepers.get(id)
    if (!keeper) return undefined
    return buildCandles(keeper.cfg.coingeckoId, keeper.dexPool, range, keeper.recordedTicks())
  }

  subscribe(listener: (state: HubState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return
    const state = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(state)
      } catch {
        // Ignore individual closed-stream listener errors.
      }
    }
  }

  // One issuer quote for all markets. Never delay an oracle update for it.
  async refreshUsdyYield(): Promise<void> {
    if (Date.now() < this.nextYieldFetch) return
    this.nextYieldFetch = Date.now() + 5 * 60_000
    try {
      this.usdyYield = await fetchUsdyYield()
      this.nextYieldFetch = Date.now() + 3_600_000
      this.emit()
    } catch (error) {
      console.warn("Could not refresh USDY yield estimate", error)
    }
  }

  startPolling(intervalMs = Number(process.env.KEEPER_POLL_MS ?? "2000")): void {
    if (this.pollTimer) return
    void this.refreshUsdyYield()
    this.pollTimer = setInterval(() => {
      void this.refreshUsdyYield()
      void this.tick().catch(() => {
        // Keep the background loop resilient during transient RPC or feed errors.
      })
    }, intervalMs)
    this.pollTimer.unref()
  }

  async tick(signal?: AbortSignal): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const feeds = await this.feeds.poll(signal)
      // Markets are independent, so their on-chain publishes and rebalances run side by side.
      // One market failing (e.g. an RPC hiccup) must not hold the others back.
      await Promise.allSettled(
        [...this.keepers.values()].map(async (keeper) => {
          const feed = feeds.get(keeper.cfg.id)
          if (feed) await keeper.applyFeed(feed)
        })
      )
      this.emit()
    } finally {
      this.busy = false
    }
  }

  private keeperFor(id: string): MarketKeeper {
    const keeper = this.keepers.get(id)
    if (!keeper) throw new Error(`Unknown market "${id}"`)
    return keeper
  }

  async setShock(marketId: string, pct: number): Promise<void> {
    this.keeperFor(marketId).setShock(pct)
    await this.tick()
  }

  async trade(req: TradeRequest): Promise<void> {
    const keeper = this.keeperFor(req.market)
    if (!TRANCHES.includes(req.tranche)) throw new Error("Unknown tranche")
    if (req.side !== "buy" && req.side !== "sell") throw new Error("Side must be buy or sell")
    if (typeof req.amount !== "number" || !Number.isFinite(req.amount) || req.amount <= 0) {
      throw new Error("Amount must be greater than zero")
    }
    const amount = toE6(req.amount)
    const key = `${req.market}:${req.tranche}`
    const pos = this.positions.get(key) ?? { shares: 0n, costUsd: 0n }

    if (req.side === "buy") {
      if (amount > this.cashE6) throw new Error("Not enough cash")
      const fill = await keeper.trade(req.tranche, "buy", amount)
      this.cashE6 -= fill.usd
      pos.shares += fill.shares
      pos.costUsd += fill.usd
    } else {
      if (amount > pos.shares) throw new Error(`You only hold ${toNum(pos.shares).toFixed(2)} shares`)
      const fill = await keeper.trade(req.tranche, "sell", amount)
      this.cashE6 += fill.usd
      pos.costUsd -= (pos.costUsd * fill.shares) / pos.shares
      pos.shares -= fill.shares
    }

    if (pos.shares > 0n) this.positions.set(key, pos)
    else this.positions.delete(key)
    this.emit()
  }

  // -------------------------------------------------------------------------
  // Wallet trading: real swaps against the on-chain markets
  // -------------------------------------------------------------------------

  private tradable(): { keeper: MarketKeeper; info: NonNullable<MarketKeeper["trading"]> }[] {
    return [...this.keepers.values()].flatMap((keeper) =>
      keeper.trading ? [{ keeper, info: keeper.trading }] : []
    )
  }

  private walletChain(): { chain: Chain; usdcMint: Address } {
    const first = this.tradable()[0]
    if (!this.chain || !first) throw new Error("Wallet trading is not enabled on this server")
    return { chain: this.chain, usdcMint: first.info.usdcMint }
  }

  private static walletAddress(raw: unknown): Address {
    if (typeof raw !== "string" || !isAddress(raw)) throw new Error("Invalid wallet address")
    return address(raw)
  }

  /** Mints test USDC (and a little fee SOL when the wallet is empty) to a wallet. */
  async faucet(rawWallet: unknown): Promise<{ signature: string; usdc: number }> {
    const wallet = Hub.walletAddress(rawWallet)
    const { chain, usdcMint } = this.walletChain()
    const last = this.faucetAt.get(wallet) ?? 0
    if (Date.now() - last < FAUCET_COOLDOWN_MS) {
      throw new Error("This wallet used the faucet a moment ago. Try again in a minute.")
    }
    this.faucetAt.set(wallet, Date.now())
    try {
      const signature = await chain.faucet(wallet, usdcMint, FAUCET_USDC_E6)
      return { signature, usdc: toNum(FAUCET_USDC_E6) }
    } catch (err) {
      this.faucetAt.delete(wallet)
      throw err
    }
  }

  /** A wallet's SOL, test USDC and tranche share balances across every tradable market. */
  async wallet(rawWallet: unknown) {
    const wallet = Hub.walletAddress(rawWallet)
    const { chain, usdcMint } = this.walletChain()
    const slots = this.tradable().flatMap(({ keeper, info }) =>
      TRANCHES.map((tranche) => ({ keeper, tranche, mint: info.mints[tranche] }))
    )
    const accounts = await Promise.all([usdcMint, ...slots.map((s) => s.mint)].map((m) => ataOf(wallet, m)))
    const [amounts, lamports] = await Promise.all([chain.tokenAmounts(accounts), chain.solBalance(wallet)])
    const costs = await Promise.all(slots.map(({ mint }, i) => {
      const shares = amounts[i + 1]!
      return shares ? chain.positionCost(wallet, accounts[i + 1]!, accounts[0]!, mint, shares) : null
    }))
    const positions = slots.flatMap(({ keeper, tranche }, i) => {
      const shares = amounts[i + 1]!
      if (shares === 0n) return []
      return [
        {
          market: keeper.cfg.id,
          symbol: keeper.cfg.symbol,
          tranche,
          token: keeper.tokenOf(tranche),
          shares: toNum(shares),
          costUsd: costs[i] == null ? null : toNum(costs[i]),
          valueUsd: toNum((shares * keeper.navE6(tranche)) / PRICE_SCALE)
        }
      ]
    })
    return {
      address: wallet,
      faucetReadyAt: this.faucetAt.has(wallet) ? this.faucetAt.get(wallet)! + FAUCET_COOLDOWN_MS : 0,
      sol: Number(lamports) / 1e9,
      usdc: toNum(amounts[0]!),
      positions
    }
  }

  /** Builds the unsigned swap transaction for a wallet to sign. */
  async buildTrade(req: TradeRequest & { wallet?: unknown }): Promise<{ transaction: string }> {
    const wallet = Hub.walletAddress(req.wallet)
    const keeper = this.keeperFor(req.market)
    const { chain } = this.walletChain()
    const info = keeper.trading
    if (!info) throw new Error(`${keeper.cfg.symbol} is not tradable on-chain`)
    if (!TRANCHES.includes(req.tranche)) throw new Error("Unknown tranche")
    if (req.side !== "buy" && req.side !== "sell") throw new Error("Side must be buy or sell")
    if (typeof req.amount !== "number" || !Number.isFinite(req.amount) || req.amount <= 0) {
      throw new Error("Amount must be greater than zero")
    }
    const amount = toE6(req.amount)
    if (req.side === "buy" && req.tranche === "mezz") keeper.checkMezzDeposit(amount)
    if (req.side === "buy" && req.tranche === "short" && amount > keeper.shortCapacityUsd()) {
      throw new Error("Short capacity changed. Check the available amount and try again.")
    }
    const nav = keeper.navE6(req.tranche)
    if (nav <= 0n) throw new Error("This tranche has no value right now")
    const quoted = req.side === "buy" ? (amount * PRICE_SCALE) / nav : (amount * nav) / PRICE_SCALE
    const slippage = req.side === "buy" ? BUY_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS
    const transaction = await chain.buildTrade({
      wallet,
      usdcMint: info.usdcMint,
      addresses: info,
      tranche: req.tranche,
      side: req.side,
      amount,
      minOut: (quoted * (10_000n - slippage)) / 10_000n
    })
    return { transaction }
  }

  /** Submits a signed swap, waits for it to confirm, then refreshes every on-chain market. */
  async sendTrade(transaction: unknown): Promise<{ signature: string }> {
    if (typeof transaction !== "string" || transaction.length === 0 || transaction.length > 4_000) {
      throw new Error("Invalid transaction")
    }
    const { chain } = this.walletChain()
    const signature = await chain.sendSigned(transaction)
    await Promise.all(this.tradable().map(({ keeper }) => keeper.refresh()))
    this.emit()
    return { signature }
  }

  /** Closes nothing: positions are dropped and cash returns to the starting balance. */
  resetAccount(): void {
    this.cashE6 = STARTING_CASH_E6
    this.positions.clear()
    this.emit()
  }

  getState() {
    const markets: MarketSnapshot[] = [...this.keepers.values()].map((k) => k.getSnapshot())

    let positionsE6 = 0n
    const positions = [...this.positions].map(([key, pos]) => {
      const [marketId, tranche] = key.split(":") as [string, Tranche]
      const keeper = this.keeperFor(marketId)
      const valueE6 = (pos.shares * keeper.navE6(tranche)) / PRICE_SCALE
      positionsE6 += valueE6
      const pnlE6 = valueE6 - pos.costUsd
      return {
        market: marketId,
        symbol: keeper.cfg.symbol,
        tranche,
        token: keeper.tokenOf(tranche),
        shares: toNum(pos.shares),
        costUsd: toNum(pos.costUsd),
        valueUsd: toNum(valueE6),
        pnlUsd: toNum(pnlE6),
        pnlPct: pos.costUsd > 0n ? (Number(pnlE6) / Number(pos.costUsd)) * 100 : 0
      }
    })

    const equityE6 = this.cashE6 + positionsE6
    return {
      markets,
      usdyYield: this.usdyYield && Date.now() - this.usdyYield.fetchedAt < 86_400_000 ? this.usdyYield : null,
      /** Set when markets are live on a cluster and trades are signed by the user's wallet. */
      chain:
        this.chain && this.tradable().length > 0
          ? {
              cluster: this.chain.cluster === "mainnet-fork" && process.env.FORK_ACCESS_TOKEN ? "surfpool" : this.chain.cluster,
              faucetUsd: toNum(FAUCET_USDC_E6),
              // Only a local fork's RPC is shared, for explorer links: a cluster RPC may carry a key.
              ...(this.chain.cluster === "mainnet-fork" && !process.env.FORK_ACCESS_TOKEN ? { rpcUrl: this.chain.rpcUrl } : {})
            }
          : null,
      account: {
        startingUsd: toNum(STARTING_CASH_E6),
        cashUsd: toNum(this.cashE6),
        equityUsd: toNum(equityE6),
        pnlUsd: toNum(equityE6 - STARTING_CASH_E6),
        positions
      }
    }
  }
}

export type HubState = ReturnType<Hub["getState"]>
