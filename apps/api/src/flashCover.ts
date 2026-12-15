import { address, generateKeyPairSigner, type TransactionSigner } from "@solana/kit"
import { BPS_SCALE, PRICE_SCALE, type MarketState } from "./engine.ts"
import type { AtomicCoverExecutor, AtomicCoverProposal } from "./keeper.ts"
import {
  ROUTE_DEX_COVER,
  ROUTE_INTERNAL_SETTLE,
  TOKEN_2022_PROGRAM,
  ataOf,
  beginShortCoverIx,
  coverVaultAddresses,
  createAtaIx,
  finalizeShortCoverIx,
  initCoverVaultsIx,
  transferStockIx,
  transferTokenIx
} from "./program.ts"
import type { Chain, MarketChainInfo } from "./solana.ts"
import { setTokenBalance } from "./surfnet.ts"

export const USDY_MINT = address("A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6")

const ceilDiv = (n: bigint, d: bigint) => (n + d - 1n) / d

/** Exact-output fixture quote. Charge for the entire fill or reject it, never subsidize a gap. */
export function quoteCover({ market: m, proposedRwa, trigger, preferInternal }: AtomicCoverProposal) {
  if (
    proposedRwa <= 0n ||
    proposedRwa > trigger.maxRwaToCover ||
    m.usdyPriceE6 <= 0n ||
    trigger.settlePxE6 <= 0n
  )
    throw new Error("Invalid cover size or price")
  if (preferInternal && !trigger.internalAllowed) throw new Error("Internal settlement unavailable")
  const principal = ceilDiv(proposedRwa * trigger.settlePxE6, PRICE_SCALE)
  const spread = preferInternal ? trigger.feeBps : m.dexImpactBps
  const cost = ceilDiv(principal * (BPS_SCALE + spread), BPS_SCALE)
  const usdy = ceilDiv(
    cost * (BPS_SCALE + BigInt(m.usdySwapSlipBps)) * PRICE_SCALE,
    BPS_SCALE * m.usdyPriceE6
  )
  if (usdy > m.shortUsdyShares) throw new Error("Insufficient USDY for the quoted cover")
  return { usdy, minOut: preferInternal ? cost : proposedRwa }
}

/** Called only on a verified loopback Surfpool instance. The funded maker is a test venue. */
export async function prepareSurfpoolCover(
  chain: Chain,
  keeper: TransactionSigner,
  trading: MarketChainInfo,
  initial: MarketState
): Promise<AtomicCoverExecutor> {
  const { market, usdcVault, usdcMint } = trading
  const mint = address(initial.rwaMint)
  const decimals = initial.rwaDecimals
  if (decimals < 6 || decimals > 12 || initial.keeper !== keeper.address)
    throw new Error("Unsupported Surfpool cover market or keeper")
  const rawPerUnit = 10n ** BigInt(decimals - 6)
  const maker = await generateKeyPairSigner()
  const [vaults, keeperUsdy, makerUsdy, makerCash, makerStock] = await Promise.all([
    coverVaultAddresses(market),
    ataOf(keeper.address, USDY_MINT),
    ataOf(maker.address, USDY_MINT),
    ataOf(maker.address, usdcMint),
    ataOf(maker.address, mint, TOKEN_2022_PROGRAM)
  ])
  const [existing] = await chain.accountData([vaults.coverVaults])
  const seedStock = existing ? 0n : initial.longRwaSpot * rawPerUnit
  const seedUsdy = existing ? 0n : initial.shortUsdyShares
  // Only the disposable counterparty receives cheatcode funding. Never reset existing vault balances.
  await setTokenBalance(
    chain.rpcUrl,
    maker.address,
    mint,
    seedStock + initial.deskRwaReserve * rawPerUnit,
    TOKEN_2022_PROGRAM
  )
  await setTokenBalance(chain.rpcUrl, maker.address, usdcMint, initial.deskUsdcReserve)
  await setTokenBalance(chain.rpcUrl, maker.address, USDY_MINT, seedUsdy)
  if (!existing) {
    await chain.send([
      initCoverVaultsIx({ authority: keeper, market, rwaMint: mint, usdyMint: USDY_MINT, vaults }),
      transferStockIx(makerStock, mint, vaults.rwaVault, maker, seedStock, decimals),
      transferTokenIx(makerUsdy, vaults.usdyVault, maker, seedUsdy)
    ])
  }
  const common = { keeper, market, vaults, usdcVault }
  return async (proposal) => {
    const { usdy, minOut } = quoteCover(proposal)
    const { proposedRwa, preferInternal } = proposal
    const instructions = [
      createAtaIx(keeper, keeperUsdy, keeper.address, USDY_MINT),
      beginShortCoverIx({
        ...common,
        keeperUsdy,
        proposedRwa,
        maxUsdySpend: usdy,
        minOut,
        routeKind: preferInternal ? ROUTE_INTERNAL_SETTLE : ROUTE_DEX_COVER
      }),
      transferTokenIx(keeperUsdy, makerUsdy, keeper, usdy),
      preferInternal
        ? transferTokenIx(makerCash, usdcVault, maker, minOut)
        : transferStockIx(makerStock, mint, vaults.rwaVault, maker, proposedRwa * rawPerUnit, decimals),
      finalizeShortCoverIx(common)
    ]
    const submittedAtMs = Date.now()
    const txSignature = await chain.send(instructions)
    return {
      route: preferInternal ? "internal" : "dex",
      submittedAtMs,
      confirmedAtMs: Date.now(),
      txSignature,
      usdySpent: usdy
    }
  }
}
