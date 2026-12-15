/**
 * Addresses and instruction builders for the Hugetail program's token-moving side: launching a
 * market (`initialize_market`, `enable_trading`) and user swaps (`buy`, `sell`), plus the few SPL
 * Token instructions around them. Shared by the API and by `apps/program/scripts`.
 */
import {
  AccountRole,
  address,
  getAddressEncoder,
  getConstantEncoder,
  getHiddenPrefixEncoder,
  getI64Encoder,
  getProgramDerivedAddress,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  getU8Encoder,
  type Address,
  type Encoder,
  type Instruction,
  type TransactionSigner
} from "@solana/kit"
import { createHash } from "node:crypto"

export const PROGRAM_ID = address(
  process.env.HUGETAIL_PROGRAM_ID ?? "huge49Pf3QDGoAtrGmhJzonx1UFggq6JTjMbgCFx4NH"
)
export const SYSTEM_PROGRAM = address("11111111111111111111111111111111")
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA")
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
export const SYSVAR_INSTRUCTIONS = address("Sysvar1nstructions1111111111111111111111111")

export const ROUTE_DEX_COVER = 0
export const ROUTE_INTERNAL_SETTLE = 1

/** Size of an SPL Token mint account. */
export const MINT_SPACE = 82n
/** USDC and every tranche share use 6 decimals. */
export const SHARE_DECIMALS = 6

export const TRANCHES = ["long", "short", "senior", "mezz"] as const
export type TrancheName = (typeof TRANCHES)[number]

const addressEncoder = getAddressEncoder()
const u64 = getU64Encoder()
const i64 = getI64Encoder()
const u8 = getU8Encoder()
const text = new TextEncoder()

/** Anchor instruction discriminator: the first 8 bytes of sha256("global:<name>"). */
const discriminator = (name: string) =>
  new Uint8Array(createHash("sha256").update(`global:${name}`).digest().subarray(0, 8))

/** Instruction data = discriminator followed by the Borsh-encoded args. */
const ixEncoder = <T extends object>(name: string, args: Encoder<T>): Encoder<T> =>
  getHiddenPrefixEncoder(args, [getConstantEncoder(discriminator(name))])

const pda = async (seeds: (Uint8Array | ReturnType<typeof addressEncoder.encode>)[]) =>
  (await getProgramDerivedAddress({ programAddress: PROGRAM_ID, seeds }))[0]

/** The market account for an underlying RWA mint. */
export const marketPda = (rwaMint: Address) =>
  pda([text.encode("market"), addressEncoder.encode(rwaMint)])

/** The program-wide config naming the admin who may create markets. */
export const configPda = () => pda([text.encode("config")])

export const BPF_LOADER_UPGRADEABLE = address("BPFLoaderUpgradeab1e11111111111111111111111")

/** The program's ProgramData account, which records its upgrade authority. */
export const programDataAddress = async () =>
  (
    await getProgramDerivedAddress({
      programAddress: BPF_LOADER_UPGRADEABLE,
      seeds: [addressEncoder.encode(PROGRAM_ID)]
    })
  )[0]

export interface MarketAddresses {
  market: Address
  usdcVault: Address
  mints: Record<TrancheName, Address>
}

/** The market's USDC vault and tranche share mints, all derived from the market address. */
export async function marketAddresses(market: Address): Promise<MarketAddresses> {
  const of = (seed: string) => pda([text.encode(seed), addressEncoder.encode(market)])
  const [usdcVault, long, short, senior, mezz] = await Promise.all([
    of("vault"),
    of("long"),
    of("short"),
    of("senior"),
    of("mezz")
  ])
  return { market, usdcVault, mints: { long, short, senior, mezz } }
}

export interface CoverVaultAddresses {
  coverVaults: Address
  rwaVault: Address
  usdyVault: Address
}

/** PDA addresses for physical RWA + USDY custody and atomic flash-cover rebalancing. */
export async function coverVaultAddresses(market: Address): Promise<CoverVaultAddresses> {
  const of = (seed: string) => pda([text.encode(seed), addressEncoder.encode(market)])
  const [coverVaults, rwaVault, usdyVault] = await Promise.all([
    of("cover_vaults"),
    of("rwa_vault"),
    of("usdy_vault")
  ])
  return { coverVaults, rwaVault, usdyVault }
}

/** The associated token account of `owner` for `mint`. */
export async function ataOf(owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM): Promise<Address> {
  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [
      addressEncoder.encode(owner),
      addressEncoder.encode(tokenProgram),
      addressEncoder.encode(mint)
    ]
  })
  return ata
}

const signerMeta = (signer: TransactionSigner, writable: boolean) => ({
  address: signer.address,
  role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER,
  signer
})
const writable = (a: Address) => ({ address: a, role: AccountRole.WRITABLE })
const readonly = (a: Address) => ({ address: a, role: AccountRole.READONLY })

// ---------------------------------------------------------------------------
// Hugetail program
// ---------------------------------------------------------------------------

export interface InitializeMarketArgs {
  keeper: Address
  usdcMint: Address
  seniorMint: Address
  longMint: Address
  shortMint: Address
  initialPriceE6: bigint
  initialUsdyPriceE6: bigint
  initialDexPriceE6: bigint
  initialDexImpactBps: bigint
  initialEwmaVarE12: bigint
  initialTs: bigint
  initialLongRwa: bigint
  initialSeniorSupply: bigint
  initialShortUsdc: bigint
  initialShortBorrowRwa: bigint
  deskRwaReserve: bigint
  deskUsdcReserve: bigint
}

const initializeMarketEncoder = ixEncoder(
  "initialize_market",
  getStructEncoder([
    ["keeper", addressEncoder],
    ["usdcMint", addressEncoder],
    ["seniorMint", addressEncoder],
    ["longMint", addressEncoder],
    ["shortMint", addressEncoder],
    ["initialPriceE6", u64],
    ["initialUsdyPriceE6", u64],
    ["initialDexPriceE6", u64],
    ["initialDexImpactBps", u64],
    ["initialEwmaVarE12", u64],
    ["initialTs", i64],
    ["initialLongRwa", u64],
    ["initialSeniorSupply", u64],
    ["initialShortUsdc", u64],
    ["initialShortBorrowRwa", u64],
    ["deskRwaReserve", u64],
    ["deskUsdcReserve", u64]
  ])
)

const initializeConfigEncoder = ixEncoder(
  "initialize_config",
  getStructEncoder([["admin", addressEncoder]])
)

/** Upgrade authority only: creates the config and names `admin`. */
export function initializeConfigIx(
  upgradeAuthority: TransactionSigner,
  programData: Address,
  config: Address,
  admin: Address
): Instruction {
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      signerMeta(upgradeAuthority, true),
      readonly(programData),
      writable(config),
      readonly(SYSTEM_PROGRAM)
    ],
    data: initializeConfigEncoder.encode({ admin })
  }
}

/** Admin only: creates the market for `rwaMint`, which must be an SPL Token or Token-2022 mint. */
export function initializeMarketIx(
  admin: TransactionSigner,
  config: Address,
  rwaMint: Address,
  market: Address,
  args: InitializeMarketArgs
): Instruction {
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      signerMeta(admin, true),
      readonly(config),
      readonly(rwaMint),
      writable(market),
      readonly(SYSTEM_PROGRAM)
    ],
    data: initializeMarketEncoder.encode(args)
  }
}

export function enableTradingIx(
  authority: TransactionSigner,
  usdcMint: Address,
  a: MarketAddresses
): Instruction {
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      signerMeta(authority, true),
      writable(a.market),
      readonly(usdcMint),
      writable(a.usdcVault),
      writable(a.mints.long),
      writable(a.mints.short),
      writable(a.mints.senior),
      writable(a.mints.mezz),
      readonly(TOKEN_PROGRAM),
      readonly(SYSTEM_PROGRAM)
    ],
    data: discriminator("enable_trading")
  }
}

const tradeArgs = getStructEncoder([
  ["tranche", u8],
  ["amount", u64],
  ["minOut", u64]
])
const buyEncoder = ixEncoder("buy", tradeArgs)
const sellEncoder = ixEncoder("sell", tradeArgs)

export interface TradeIxInput {
  side: "buy" | "sell"
  tranche: TrancheName
  /** USDC to spend on a buy, shares to burn on a sell (6 decimals). */
  amount: bigint
  /** The least shares (buy) or USDC (sell) the user accepts. */
  minOut: bigint
  /** The user's wallet; pass a signer when this process signs for it. */
  user: Address | TransactionSigner
  userUsdc: Address
  userShares: Address
  addresses: MarketAddresses
}

export function tradeIx(t: TradeIxInput): Instruction {
  const user =
    typeof t.user === "string"
      ? { address: t.user, role: AccountRole.READONLY_SIGNER }
      : signerMeta(t.user, false)
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      user,
      writable(t.addresses.market),
      writable(t.addresses.usdcVault),
      writable(t.userUsdc),
      writable(t.addresses.mints[t.tranche]),
      writable(t.userShares),
      readonly(TOKEN_PROGRAM)
    ],
    data: (t.side === "buy" ? buyEncoder : sellEncoder).encode({
      tranche: TRANCHES.indexOf(t.tranche),
      amount: t.amount,
      minOut: t.minOut
    })
  }
}

export function initCoverVaultsIx(input: {
  authority: TransactionSigner
  market: Address
  rwaMint: Address
  usdyMint: Address
  vaults: CoverVaultAddresses
  rwaTokenProgram?: Address
}): Instruction {
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      signerMeta(input.authority, true),
      readonly(input.market),
      readonly(input.rwaMint),
      readonly(input.usdyMint),
      writable(input.vaults.coverVaults),
      writable(input.vaults.rwaVault),
      writable(input.vaults.usdyVault),
      readonly(input.rwaTokenProgram ?? TOKEN_2022_PROGRAM),
      readonly(TOKEN_PROGRAM),
      readonly(SYSTEM_PROGRAM)
    ],
    data: discriminator("init_cover_vaults")
  }
}

const beginShortCoverEncoder = ixEncoder(
  "begin_short_cover",
  getStructEncoder([
    ["proposedRwa", u64],
    ["maxUsdySpend", u64],
    ["minOut", u64],
    ["routeKind", u8]
  ])
)

export function beginShortCoverIx(input: {
  keeper: TransactionSigner
  market: Address
  vaults: CoverVaultAddresses
  usdcVault: Address
  keeperUsdy: Address
  proposedRwa: bigint
  maxUsdySpend: bigint
  minOut: bigint
  routeKind: number
}): Instruction {
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      signerMeta(input.keeper, false),
      readonly(input.market),
      writable(input.vaults.coverVaults),
      readonly(input.vaults.rwaVault),
      writable(input.vaults.usdyVault),
      readonly(input.usdcVault),
      writable(input.keeperUsdy),
      readonly(SYSVAR_INSTRUCTIONS),
      readonly(TOKEN_PROGRAM)
    ],
    data: beginShortCoverEncoder.encode({
      proposedRwa: input.proposedRwa,
      maxUsdySpend: input.maxUsdySpend,
      minOut: input.minOut,
      routeKind: input.routeKind
    })
  }
}

export function finalizeShortCoverIx(input: {
  keeper: TransactionSigner
  market: Address
  vaults: CoverVaultAddresses
  usdcVault: Address
}): Instruction {
  return {
    programAddress: PROGRAM_ID,
    accounts: [
      signerMeta(input.keeper, false),
      writable(input.market),
      writable(input.vaults.coverVaults),
      readonly(input.vaults.rwaVault),
      readonly(input.vaults.usdyVault),
      readonly(input.usdcVault)
    ],
    data: discriminator("finalize_short_cover")
  }
}

// ---------------------------------------------------------------------------
// System and SPL Token
// ---------------------------------------------------------------------------

const u32 = getU32Encoder()

export function createAccountIx(
  payer: TransactionSigner,
  newAccount: TransactionSigner,
  lamports: bigint,
  space: bigint,
  owner: Address
): Instruction {
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [signerMeta(payer, true), signerMeta(newAccount, true)],
    data: getStructEncoder([
      ["instruction", u32],
      ["lamports", u64],
      ["space", u64],
      ["owner", addressEncoder]
    ]).encode({ instruction: 0, lamports, space, owner })
  }
}

export function transferSolIx(from: TransactionSigner, to: Address, lamports: bigint): Instruction {
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [signerMeta(from, true), writable(to)],
    data: getStructEncoder([
      ["instruction", u32],
      ["lamports", u64]
    ]).encode({ instruction: 2, lamports })
  }
}

/** SPL Token `InitializeMint2` with no freeze authority. */
export function initializeMintIx(mint: Address, decimals: number, mintAuthority: Address): Instruction {
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [writable(mint)],
    data: getStructEncoder([
      ["instruction", u8],
      ["decimals", u8],
      ["mintAuthority", addressEncoder],
      ["freezeAuthorityOption", u8]
    ]).encode({ instruction: 20, decimals, mintAuthority, freezeAuthorityOption: 0 })
  }
}

/** SPL Token `MintTo`. */
export function mintToIx(
  mint: Address,
  destination: Address,
  authority: TransactionSigner,
  amount: bigint
): Instruction {
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [writable(mint), writable(destination), signerMeta(authority, false)],
    data: getStructEncoder([
      ["instruction", u8],
      ["amount", u64]
    ]).encode({ instruction: 7, amount })
  }
}

/** TransferChecked for the demo's Token-2022 xStocks. */
export function transferStockIx(
  source: Address, mint: Address, destination: Address, owner: TransactionSigner,
  amount: bigint, decimals: number
): Instruction {
  return {
    programAddress: TOKEN_2022_PROGRAM,
    accounts: [writable(source), readonly(mint), writable(destination), signerMeta(owner, false)],
    data: getStructEncoder([["instruction", u8], ["amount", u64], ["decimals", u8]])
      .encode({ instruction: 12, amount, decimals })
  }
}

/** SPL Token `Transfer`. */
export function transferTokenIx(
  source: Address,
  destination: Address,
  owner: TransactionSigner,
  amount: bigint
): Instruction {
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [writable(source), writable(destination), signerMeta(owner, false)],
    data: getStructEncoder([
      ["instruction", u8],
      ["amount", u64]
    ]).encode({ instruction: 3, amount })
  }
}

/** Associated Token `CreateIdempotent`: creates `owner`'s token account for `mint` if missing. */
export function createAtaIx(
  payer: Address | TransactionSigner,
  ata: Address,
  owner: Address,
  mint: Address
): Instruction {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      typeof payer === "string"
        ? { address: payer, role: AccountRole.WRITABLE_SIGNER }
        : signerMeta(payer, true),
      writable(ata),
      readonly(owner),
      readonly(mint),
      readonly(SYSTEM_PROGRAM),
      readonly(TOKEN_PROGRAM)
    ],
    data: Uint8Array.from([1])
  }
}
