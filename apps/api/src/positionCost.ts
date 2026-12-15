import type { Address, createSolanaRpc } from "@solana/kit"
import { PROGRAM_ID } from "./program.ts"

interface Fill {
  before: bigint
  after: bigint
  spent: bigint
}

/** Reconcile the current holding backwards to a zero balance, then apply
 * weighted-average cost in execution order. Unknown history is never zero cost. */
export function averageCost(shares: bigint, newestFirst: Fill[]): bigint | null {
  if (shares <= 0n) return null
  let expected = shares
  for (let i = 0; i < newestFirst.length; i++) {
    const { before, after, spent } = newestFirst[i]!
    if (after !== expected || before < 0n || (after - before) * spent <= 0n) return null
    expected = before
    if (before !== 0n) continue
    let cost = 0n
    for (let j = i; j >= 0; j--) {
      const fill = newestFirst[j]!
      if (fill.after > fill.before) cost += fill.spent
      else cost -= (cost * (fill.before - fill.after)) / fill.before
    }
    return cost
  }
  return null
}

export function walletCostReader(rpc: ReturnType<typeof createSolanaRpc>) {
  const cache = new Map<string, { signature: string; shares: bigint; cost: bigint }>()
  return async (owner: Address, sharesAta: Address, cashAta: Address, mint: Address, shares: bigint) => {
    // A missing RPC history or an incoming transfer must not block wallet use.
    const options = { abortSignal: AbortSignal.timeout(3500) }
    try {
      const history = await rpc.getSignaturesForAddress(sharesAta, { commitment: "confirmed", limit: 100 }).send(options)
      const confirmed = history.filter((entry) => !entry.err)
      const latest = confirmed[0]?.signature
      if (!latest) return null
      const cached = cache.get(sharesAta)
      if (cached?.signature === latest && cached.shares === shares) return cached.cost

      const fills: Fill[] = []
      for (const { signature } of confirmed) {
        const tx = await rpc.getTransaction(signature, {
          commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0
        }).send(options)
        if (!tx?.meta || tx.meta.err) return null
        const { accountKeys, instructions } = tx.transaction.message
        const shareIndex = accountKeys.findIndex((k) => k.pubkey === sharesAta)
        const cashIndex = accountKeys.findIndex((k) => k.pubkey === cashAta)
        const { preTokenBalances: pre, postTokenBalances: post } = tx.meta
        if (!pre || !post || shareIndex < 0) return null
        const previous = pre.find((b) => b.accountIndex === shareIndex)
        const current = post.find((b) => b.accountIndex === shareIndex)
        if (!current || current.mint !== mint || current.owner !== owner) return null
        const before = BigInt(previous?.uiTokenAmount.amount ?? 0)
        const after = BigInt(current.uiTokenAmount.amount)
        if (before === after) continue
        const swaps = instructions.filter((ix) => ix.programId === PROGRAM_ID)
        const ix = swaps[0]
        if (swaps.length !== 1 || !ix || !("accounts" in ix) ||
          ix.accounts[0] !== owner || ix.accounts[3] !== cashAta ||
          ix.accounts[4] !== mint || ix.accounts[5] !== sharesAta) return null

        const cashBefore = pre.find((b) => b.accountIndex === cashIndex)
        const cashAfter = post.find((b) => b.accountIndex === cashIndex)
        if (!cashBefore || !cashAfter) return null
        const spent = BigInt(cashBefore.uiTokenAmount.amount) - BigInt(cashAfter.uiTokenAmount.amount)
        fills.push({ before, after, spent })
        if (before === 0n) break
      }
      const cost = averageCost(shares, fills)
      if (cost !== null) {
        if (cache.size >= 1024) cache.delete(cache.keys().next().value!)
        cache.set(sharesAta, { signature: latest, shares, cost })
      }
      return cost
    } catch {
      return null
    }
  }
}
