import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fixDecoderSize,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getBooleanEncoder,
  getBytesDecoder,
  getConstantEncoder,
  getHiddenPrefixEncoder,
  getI64Decoder,
  getI64Encoder,
  getSignatureFromTransaction,
  getStructDecoder,
  getStructEncoder,
  getU64Decoder,
  getU64Encoder,
  getU8Decoder,
  getU8Encoder,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Encoder,
  type Instruction,
  type KeyPairSigner,
  type ReadonlyUint8Array
} from "@solana/kit"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { walletCostReader } from "./positionCost.ts"
import { prepareSurfpoolCover } from "./flashCover.ts"
import type { AtomicCoverExecutor } from "./keeper.ts"
import type { MarketState } from "./engine.ts"
import {
  PROGRAM_ID,
  SYSTEM_PROGRAM,
  ataOf,
  createAtaIx,
  marketAddresses,
  marketPda,
  mintToIx,
  tradeIx,
  transferSolIx,
  type MarketAddresses,
  type TrancheName
} from "./program.ts"
import { MAINNET_GENESIS, isSurfnet, setLamports, setTokenBalance } from "./surfnet.ts"

export { PROGRAM_ID }


// Exact Anchor v2 IDL discriminators from apps/program/target/idl/hugetail.json
const DISC = {
  publish_price: Uint8Array.from([117, 13, 6, 171, 29, 204, 11, 1]),
  update_caps: Uint8Array.from([188, 115, 142, 158, 12, 242, 220, 239]),
  rebalance_long: Uint8Array.from([153, 145, 199, 247, 148, 107, 105, 84]),
  rebalance_short: Uint8Array.from([214, 189, 106, 64, 195, 28, 223, 160]),
  accrue_carry: Uint8Array.from([108, 233, 115, 134, 191, 22, 34, 34]),
  mint_senior: Uint8Array.from([158, 88, 8, 201, 246, 217, 2, 178]),
  redeem_senior: Uint8Array.from([105, 103, 120, 29, 178, 111, 157, 209]),
  mint_long: Uint8Array.from([187, 28, 93, 179, 120, 106, 228, 252]),
  redeem_long: Uint8Array.from([15, 222, 89, 202, 7, 120, 127, 165]),
  open_short: Uint8Array.from([66, 191, 209, 162, 3, 36, 159, 99]),
  close_short: Uint8Array.from([159, 16, 29, 141, 209, 68, 25, 0]),
  deposit_mezz: Uint8Array.from([52, 120, 49, 124, 222, 48, 87, 170]),
  withdraw_mezz: Uint8Array.from([110, 255, 110, 222, 157, 108, 50, 191])
} as const

const u64 = getU64Decoder()
const i64 = getI64Decoder()
const u8 = getU8Decoder()
const addr = getAddressDecoder()

/** Layout of the Anchor v2 `Market` account, in the field order of `apps/program/src/state.rs`. */
const marketDecoder = getStructDecoder([
  ["discriminator", fixDecoderSize(getBytesDecoder(), 8)],

  ["oraclePriceE6", u64],
  ["usdyPriceE6", u64],
  ["lastAccruedUsdyPriceE6", u64],
  ["dexPriceE6", u64],
  ["dexImpactBps", u64],
  ["oracleUpdatedTs", i64],
  ["oracleUpdatedSlot", u64],
  ["maxStalenessSlots", u64],
  ["priceUpdateCount", u64],
  ["ewmaVarE12", u64],

  ["targetCrBps", u64],
  ["lowerCrBps", u64],
  ["upperCrBps", u64],
  ["shortTargetCrBps", u64],
  ["shortLowerCrBps", u64],
  ["shortUpperCrBps", u64],
  ["shortBorrowCapBps", u64],
  ["longLeverageFeeBps", u64],
  ["carryRateBps", u64],
  ["mezzYieldBps", u64],
  ["internalSettleFeeBps", u64],
  ["maxOracleDevBps", u64],
  ["circuitBreakerCrBps", u64],

  ["maxLongTvlUsd", u64],
  ["maxShortDebtUsd", u64],
  ["maxSingleDepositUsd", u64],

  ["longRwaSpot", u64],
  ["longRwaLent", u64],
  ["longUsdcBuffer", u64],
  ["seniorSupply", u64],
  ["seniorIndexE6", u64],
  ["longJuniorSupply", u64],

  ["shortUsdyShares", u64],
  ["shortRwaDebt", u64],
  ["shortMezzSupply", u64],
  ["mezzIndexE6", u64],
  ["shortJuniorSupply", u64],

  ["deskRwaReserve", u64],
  ["deskUsdcReserve", u64],

  ["rebalanceCount", u64],
  ["internalSettleCount", u64],
  ["recallCount", u64],
  ["accruedCarryUsdc", u64],
  ["lastCarryTs", i64],

  ["authority", addr],
  ["keeper", addr],
  ["rwaMint", addr],
  ["usdcMint", addr],
  ["seniorMint", addr],
  ["longMint", addr],
  ["shortMint", addr],
  ["mezzMint", addr],

  ["bump", u8],
  ["paused", u8],
  ["dexQuoteLive", u8],
  ["usdySwapSlipBps", u8],
  ["rwaDecimals", u8],
  ["reserved", fixDecoderSize(getBytesDecoder(), 3)]
])

/** Decodes the zero-copy Anchor v2 `Market` account (8-byte discriminator + payload). */
export function decodeMarketAccount(raw: ReadonlyUint8Array): MarketState {
  if (raw.byteLength < marketDecoder.fixedSize) {
    throw new Error(`Invalid Market account length: ${raw.byteLength}`)
  }
  const { discriminator: _discriminator, reserved: _reserved, ...market } = marketDecoder.decode(raw)
  return market
}

/** Instruction data = 8-byte Anchor discriminator followed by the Borsh-encoded args. */
function ixEncoder<T extends object>(disc: Uint8Array, args: Encoder<T>): Encoder<T> {
  return getHiddenPrefixEncoder(args, [getConstantEncoder(disc)])
}

const publishPriceEncoder = ixEncoder(
  DISC.publish_price,
  getStructEncoder([
    ["priceE6", getU64Encoder()],
    ["usdyPriceE6", getU64Encoder()],
    ["dexPriceE6", getU64Encoder()],
    ["dexImpactBps", getU64Encoder()],
    ["dexQuoteLive", getBooleanEncoder()],
    ["usdySwapSlipBps", getU8Encoder()],
    ["timestamp", getI64Encoder()]
  ])
)

const updateCapsEncoder = ixEncoder(
  DISC.update_caps,
  getStructEncoder([
    ["maxLongTvlUsd", getU64Encoder()],
    ["maxShortDebtUsd", getU64Encoder()],
    ["maxSingleDepositUsd", getU64Encoder()]
  ])
)

const rebalanceShortEncoder = ixEncoder(
  DISC.rebalance_short,
  getStructEncoder([["preferInternal", getBooleanEncoder()]])
)

const amountArgs = getStructEncoder([["amount", getU64Encoder()]])

/** `ErrorCode` messages from `apps/program/src/error.rs`, in order (Anchor numbers them from 6000). */
const PROGRAM_ERRORS = [
  "This wallet is not allowed to do that",
  "Amount must be greater than zero",
  "The oracle price is invalid",
  "The oracle price is stale; try again in a few seconds",
  "The oracle and DEX prices are too far apart",
  "Arithmetic overflow",
  "The pool does not have enough collateral for this trade",
  "The pool does not have enough liquidity for this trade",
  "The short pool has reached its borrow limit",
  "The pool is already balanced",
  "Invalid risk parameters",
  "You are selling more shares than exist",
  "This market is paused",
  "The amount is above the per-trade limit",
  "The pool has reached its size limit",
  "Unknown tranche",
  "An account does not match this market",
  "Trading is already enabled",
  "The price moved too far while you were signing; try again",
  "That account is not the program's ProgramData",
  "Atomic cover must be paired with finalize_short_cover in the same transaction",
  "An atomic short cover is already in flight",
  "Leveraged Earn capacity changed. Check the latest available amount."
]

/** Turns a failed preflight into a sentence a trader can act on. */
function explainSendError(err: unknown): string {
  const text = JSON.stringify(
    [(err as { context?: unknown })?.context, (err as { cause?: { context?: unknown } })?.cause?.context],
    (_key, value) => (typeof value === "bigint" ? value.toString() : value)
  )
  const custom = /custom program error: 0x([0-9a-f]+)/i.exec(text) ?? /"Custom":"?(\d+)/.exec(text)
  if (custom) {
    const code = custom[0].includes("0x") ? parseInt(custom[1]!, 16) : Number(custom[1])
    if (code >= 6000 && PROGRAM_ERRORS[code - 6000]) return PROGRAM_ERRORS[code - 6000]!
    if (code === 1) return "Not enough tokens in your wallet for this trade"
  }
  if (/insufficient (funds|lamports)/i.test(text)) return "Not enough SOL in your wallet to pay the fee"
  if (/blockhash not found/i.test(text)) return "The transaction expired before it was sent; try again"
  return "The transaction was rejected by the network"
}

/** A connection to the cluster the markets live on, signing as the keeper. */
export interface Chain {
  readonly rpcUrl: string
  /** "devnet", "localnet", "mainnet-fork" or "custom", for display and explorer links. */
  readonly cluster: string
  readonly keeperAddress: Address
  prepareCover?: (trading: MarketChainInfo, market: MarketState) => Promise<AtomicCoverExecutor>
  /** Signs and confirms a transaction paid for by the keeper. */
  send(instructions: Instruction[]): Promise<string>
  /** The raw data of each account, or null where it does not exist. */
  accountData(addresses: Address[]): Promise<(Uint8Array | null)[]>
  /** Token amounts (raw units) held by each token account; 0 where it does not exist. */
  tokenAmounts(tokenAccounts: Address[]): Promise<bigint[]>
  solBalance(owner: Address): Promise<bigint>
  positionCost: ReturnType<typeof walletCostReader>
  /**
   * Tops a wallet up with fee SOL when it is nearly empty and gives it `usdcAmount` test USDC:
   * minted on a test cluster, set with a cheatcode on a mainnet fork (real USDC cannot be minted).
   */
  faucet(wallet: Address, usdcMint: Address, usdcAmount: bigint): Promise<string>
  /** An unsigned, base64 transaction paid for by `wallet` that makes its token accounts and trades. */
  buildTrade(input: BuildTradeInput): Promise<string>
  /** Submits a wallet-signed base64 transaction and waits for it to confirm. */
  sendSigned(base64Transaction: string): Promise<string>
}

export interface BuildTradeInput {
  wallet: Address
  usdcMint: Address
  addresses: MarketAddresses
  tranche: TrancheName
  side: "buy" | "sell"
  amount: bigint
  minOut: bigint
}

const FEE_TOP_UP_LAMPORTS = 20_000_000n
const FEE_TOP_UP_BELOW_LAMPORTS = 10_000_000n
const base64 = getBase64Encoder()

/** Connects as the keeper when `KEEPER_KEYPAIR_PATH` or `KEEPER_SECRET_KEY_JSON` is set. */
/**
 * The keeper key file. `pnpm -r` runs the API from apps/api, so a relative path is read from the
 * repository root, where the README's commands and the root .env are written from.
 */
function keeperKeyFile(path: string): string {
  return resolve(import.meta.dirname, "../../..", path.replace(/^~/, homedir()))
}

export async function tryCreateChain(): Promise<Chain | undefined> {
  const keeperKeyPath = process.env.KEEPER_KEYPAIR_PATH
  const keeperKeyJson = process.env.KEEPER_SECRET_KEY_JSON
  if (!keeperKeyPath && !keeperKeyJson) return undefined

  const rpcUrl = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899"
  const wsUrl = process.env.SOLANA_WS_URL ?? rpcUrl.replace(/^http/, "ws").replace(":8899", ":8900")
  const host = new URL(rpcUrl).hostname
  const rpc = createSolanaRpc(rpcUrl)
  const confirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(wsUrl)
  })
  // The keeper sets prices and hands out test USDC: it must never run against mainnet. A Surfpool
  // fork of mainnet reports mainnet's genesis hash too, but answers Surfpool's own RPC methods.
  const genesis = await rpc.getGenesisHash().send()
  if (host.includes("devnet") && genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") {
    throw new Error("Expected Solana devnet")
  }
  const fork = genesis === MAINNET_GENESIS
  if (fork && !(await isSurfnet(rpcUrl))) {
    console.warn("KEEPER key ignored: SOLANA_RPC_URL points at mainnet. Running paper markets.")
    return undefined
  }
  const cluster = fork
    ? "mainnet-fork"
    : host.includes("devnet")
      ? "devnet"
      : host === "127.0.0.1" || host === "localhost"
        ? "localnet"
        : "custom"

  const rawKey = keeperKeyJson
    ? (JSON.parse(keeperKeyJson) as number[])
    : (JSON.parse(await readFile(keeperKeyFile(keeperKeyPath!), "utf8")) as number[])
  const keeper: KeyPairSigner = await createKeyPairSignerFromBytes(Uint8Array.from(rawKey))

  async function send(instructions: Instruction[]): Promise<string> {
    const { value: blockhash } = await rpc.getLatestBlockhash().send()
    const tx = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(keeper, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions(instructions, m)
      )
    )
    assertIsTransactionWithBlockhashLifetime(tx)
    await confirm(tx, { commitment: "confirmed", abortSignal: AbortSignal.timeout(30_000) })
    return String(getSignatureFromTransaction(tx))
  }

  async function accountData(addresses: Address[]): Promise<(Uint8Array | null)[]> {
    if (addresses.length === 0) return []
    const { value } = await rpc
      .getMultipleAccounts(addresses, { commitment: "confirmed", encoding: "base64" })
      .send()
    return value.map((acct) => (acct ? new Uint8Array(base64.encode(acct.data[0])) : null))
  }

  const localSurfpool = ["127.0.0.1", "localhost", "[::1]"].includes(host) && await isSurfnet(rpcUrl)
  const chain: Chain = {
    prepareCover: localSurfpool
      ? (trading, market) => prepareSurfpoolCover(chain, keeper, trading, market)
      : undefined,
    rpcUrl,
    cluster,
    keeperAddress: keeper.address,
    send,
    accountData,
    async tokenAmounts(tokenAccounts) {
      // An SPL token account stores its amount as a u64 after the 32-byte mint and owner.
      const data = await accountData(tokenAccounts)
      return data.map((d) => (d && d.length >= 72 ? u64.decode(d, 64) : 0n))
    },
    positionCost: walletCostReader(rpc),
    async solBalance(owner) {
      return (await rpc.getBalance(owner, { commitment: "confirmed" }).send()).value
    },
    async faucet(wallet, usdcMint, usdcAmount) {
      const ata = await ataOf(wallet, usdcMint)
      const lamports = (await rpc.getBalance(wallet, { commitment: "confirmed" }).send()).value
      if (fork) {
        if (lamports < FEE_TOP_UP_BELOW_LAMPORTS) {
          await setLamports(rpcUrl, wallet, lamports + FEE_TOP_UP_LAMPORTS)
        }
        const [data] = await accountData([ata])
        const held = data && data.length >= 72 ? u64.decode(data, 64) : 0n
        await setTokenBalance(rpcUrl, wallet, usdcMint, held + usdcAmount)
        return "surfnet-cheatcode"
      }
      // Keep the public test faucet from spending the fee reserve for price updates.
      if (cluster === "devnet" && await chain.solBalance(keeper.address) < 150_000_000n) {
        throw new Error("The devnet faucet needs a refill.")
      }
      const topUp = cluster === "devnet" ? 10_000_000n : FEE_TOP_UP_LAMPORTS
      return send([
        ...(lamports < (cluster === "devnet" ? 2_500_000n : FEE_TOP_UP_BELOW_LAMPORTS)
          ? [transferSolIx(keeper, wallet, topUp)]
          : []),
        createAtaIx(keeper, ata, wallet, usdcMint),
        mintToIx(usdcMint, ata, keeper, usdcAmount)
      ])
    },
    async buildTrade(t) {
      const shareMint = t.addresses.mints[t.tranche]
      const [userUsdc, userShares] = await Promise.all([
        ataOf(t.wallet, t.usdcMint),
        ataOf(t.wallet, shareMint)
      ])
      const { value: blockhash } = await rpc.getLatestBlockhash().send()
      const message = pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(t.wallet, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) =>
          appendTransactionMessageInstructions(
            [
              createAtaIx(t.wallet, userUsdc, t.wallet, t.usdcMint),
              createAtaIx(t.wallet, userShares, t.wallet, shareMint),
              tradeIx({
                side: t.side,
                tranche: t.tranche,
                amount: t.amount,
                minOut: t.minOut,
                user: t.wallet,
                userUsdc,
                userShares,
                addresses: t.addresses
              })
            ],
            m
          )
      )
      return getBase64EncodedWireTransaction(compileTransaction(message))
    },
    async sendSigned(base64Transaction) {
      const signature = await rpc
        .sendTransaction(base64Transaction as Base64EncodedWireTransaction, {
          encoding: "base64",
          preflightCommitment: "confirmed"
        })
        .send()
        .catch((err: unknown) => {
          throw new Error(explainSendError(err))
        })
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        const { value } = await rpc.getSignatureStatuses([signature]).send()
        const status = value[0]
        if (status?.err) throw new Error("The transaction failed on-chain")
        if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
          return String(signature)
        }
        await new Promise((r) => setTimeout(r, 500))
      }
      throw new Error("The transaction was sent but did not confirm in time")
    }
  }
  return chain
}

/** Where a tradable market's accounts live. */
export interface MarketChainInfo extends MarketAddresses {
  usdcMint: Address
}

export interface OnChainBridge {
  readonly marketAddress: Address
  /** Set once trading is enabled on-chain (vault and tranche mints exist). */
  readonly trading: MarketChainInfo | undefined
  fetchMarket(): Promise<MarketState>
  publishPrice(
    priceE6: bigint,
    usdyPriceE6: bigint,
    dexPriceE6: bigint,
    dexImpactBps: bigint,
    dexQuoteLive: boolean,
    usdySwapSlipBps: number,
    timestamp: bigint
  ): Promise<string>
  updateCaps(
    maxLongTvlUsd: bigint,
    maxShortDebtUsd: bigint,
    maxSingleDepositUsd: bigint
  ): Promise<string>
  rebalanceLong(): Promise<string>
  rebalanceShort(preferInternal: boolean): Promise<string>
  accrueCarry(): Promise<string>
  runUserAction(
    kind:
      | "mint_senior"
      | "redeem_senior"
      | "mint_long"
      | "redeem_long"
      | "open_short"
      | "close_short"
      | "deposit_mezz"
      | "withdraw_mezz",
    amount: bigint
  ): Promise<string>
}

/**
 * Drives the market account for `rwaMint` (or the explicit `marketEnv` address) on-chain.
 * Returns undefined when that account does not exist on the cluster.
 */
export async function tryCreateOnChainBridge(
  chain: Chain,
  rwaMint: string,
  marketEnv: string | undefined
): Promise<OnChainBridge | undefined> {
  const marketAddress = marketEnv ? address(marketEnv) : await marketPda(address(rwaMint))

  async function fetchMarket(): Promise<MarketState> {
    const [data] = await chain.accountData([marketAddress])
    if (!data) throw new Error(`Market account ${marketAddress} not found on ${chain.cluster}`)
    return decodeMarketAccount(data)
  }

  let first: MarketState
  try {
    first = await fetchMarket()
  } catch {
    return undefined
  }
  const trading: MarketChainInfo | undefined =
    first.mezzMint === SYSTEM_PROGRAM
      ? undefined
      : { ...(await marketAddresses(marketAddress)), usdcMint: address(first.usdcMint) }

  const sendKeeperIx = (data: ReadonlyUint8Array) =>
    chain.send([
      {
        programAddress: PROGRAM_ID,
        accounts: [
          { address: chain.keeperAddress, role: AccountRole.READONLY_SIGNER },
          { address: marketAddress, role: AccountRole.WRITABLE }
        ],
        data
      }
    ])

  return {
    marketAddress,
    trading,
    fetchMarket,
    publishPrice: (priceE6, usdyPriceE6, dexPriceE6, dexImpactBps, dexQuoteLive, usdySwapSlipBps, timestamp) =>
      sendKeeperIx(
        publishPriceEncoder.encode({
          priceE6,
          usdyPriceE6,
          dexPriceE6,
          dexImpactBps,
          dexQuoteLive,
          usdySwapSlipBps: Math.min(255, Math.max(0, usdySwapSlipBps)),
          timestamp
        })
      ),
    updateCaps: (maxLongTvlUsd, maxShortDebtUsd, maxSingleDepositUsd) =>
      sendKeeperIx(updateCapsEncoder.encode({ maxLongTvlUsd, maxShortDebtUsd, maxSingleDepositUsd })),
    rebalanceLong: () => sendKeeperIx(DISC.rebalance_long),
    rebalanceShort: (preferInternal) => sendKeeperIx(rebalanceShortEncoder.encode({ preferInternal })),
    accrueCarry: () => sendKeeperIx(DISC.accrue_carry),
    runUserAction: (kind, amount) => sendKeeperIx(ixEncoder(DISC[kind], amountArgs).encode({ amount }))
  }
}
