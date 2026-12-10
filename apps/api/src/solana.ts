import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccount,
  fixDecoderSize,
  getAddressDecoder,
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
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Encoder,
  type KeyPairSigner,
  type ReadonlyUint8Array
} from "@solana/kit"
import { readFile } from "node:fs/promises"
import type { MarketState } from "./engine.ts"

export const PROGRAM_ID = address(
  process.env.HUGETAIL_PROGRAM_ID ?? "huge49Pf3QDGoAtrGmhJzonx1UFggq6JTjMbgCFx4NH"
)

// Exact Anchor v2 IDL discriminators from apps/program/target/idl/hugetail_counter.json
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
  ["maxStalenessSecs", i64],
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

  ["bump", u8],
  ["paused", u8],
  ["dexQuoteLive", u8],
  ["usdySwapSlipBps", u8],
  ["reserved", fixDecoderSize(getBytesDecoder(), 4)]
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

export interface OnChainBridge {
  readonly marketAddress: Address
  readonly keeperAddress: Address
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

export async function tryCreateOnChainBridge(): Promise<OnChainBridge | undefined> {
  const marketEnv = process.env.MARKET_ADDRESS
  const keeperKeyPath = process.env.KEEPER_KEYPAIR_PATH
  const keeperKeyJson = process.env.KEEPER_SECRET_KEY_JSON

  if (!marketEnv || (!keeperKeyPath && !keeperKeyJson)) {
    return undefined
  }

  const rpcUrl = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899"
  const wsUrl = process.env.SOLANA_WS_URL ?? rpcUrl.replace(/^http/, "ws").replace(":8899", ":8900")
  const rpc = createSolanaRpc(rpcUrl)
  const rpcSubscriptions = createSolanaRpcSubscriptions(wsUrl)
  const confirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions })

  const rawKey = keeperKeyJson
    ? (JSON.parse(keeperKeyJson) as number[])
    : (JSON.parse(await readFile(keeperKeyPath!, "utf8")) as number[])
  const keeper: KeyPairSigner = await createKeyPairSignerFromBytes(Uint8Array.from(rawKey))
  const marketAddress = address(marketEnv)

  async function sendKeeperIx(data: ReadonlyUint8Array): Promise<string> {
    const { value: blockhash } = await rpc.getLatestBlockhash().send()
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (tx) => setTransactionMessageFeePayerSigner(keeper, tx),
      (tx) => setTransactionMessageLifetimeUsingBlockhash(blockhash, tx),
      (tx) =>
        appendTransactionMessageInstruction(
          {
            programAddress: PROGRAM_ID,
            accounts: [
              { address: keeper.address, role: AccountRole.WRITABLE_SIGNER, signer: keeper },
              { address: marketAddress, role: AccountRole.WRITABLE }
            ],
            data
          },
          tx
        )
    )
    const tx = await signTransactionMessageWithSigners(message)
    assertIsTransactionWithBlockhashLifetime(tx)
    await confirm(tx, {
      commitment: "confirmed",
      abortSignal: AbortSignal.timeout(20_000)
    })
    return String(getSignatureFromTransaction(tx))
  }

  return {
    marketAddress,
    keeperAddress: keeper.address,
    async fetchMarket() {
      const acct = await fetchEncodedAccount(rpc, marketAddress, { commitment: "confirmed" })
      if (!acct.exists) {
        throw new Error(`Market account ${marketAddress} not found on RPC`)
      }
      return decodeMarketAccount(acct.data)
    },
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
