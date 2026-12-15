/**
 * Surfpool cheatcodes, for markets running on a local mainnet fork. A fork reports mainnet's
 * genesis hash, so it is told apart from mainnet by asking for `surfnet_getSurfnetInfo`, which
 * only Surfpool answers.
 */

/** Mainnet's genesis hash, which a mainnet fork also reports. */
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
/** Circle's USDC mint on mainnet: the real settlement token on a mainnet fork. */
export const MAINNET_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

async function call<T>(rpcUrl: string, method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(30_000)
  })
  const body = (await res.json()) as { result?: T; error?: { message: string } }
  if (body.error) throw new Error(`${method}: ${body.error.message}`)
  return body.result as T
}

/** True when the RPC is a Surfpool instance (offline or forked). */
export async function isSurfnet(rpcUrl: string): Promise<boolean> {
  try {
    await call(rpcUrl, "surfnet_getSurfnetInfo")
    return true
  } catch {
    return false
  }
}

/** Sets an account's SOL balance, creating it if needed. */
export async function setLamports(rpcUrl: string, account: string, lamports: bigint): Promise<void> {
  await call(rpcUrl, "surfnet_setAccount", [account, { lamports: Number(lamports) }])
}

/** Copies a deployed program, with its code and upgrade authority, to another address. */
export async function cloneProgram(rpcUrl: string, source: string, destination: string): Promise<void> {
  await call(rpcUrl, "surfnet_cloneProgramAccount", [source, destination])
}

/** Sets an upgradeable program's upgrade authority. */
export async function setProgramAuthority(
  rpcUrl: string,
  programId: string,
  authority: string
): Promise<void> {
  await call(rpcUrl, "surfnet_setProgramAuthority", [programId, authority])
}

/** Sets the balance of `owner`'s associated token account for `mint`, creating it if needed. */
export async function setTokenBalance(
  rpcUrl: string,
  owner: string,
  mint: string,
  amount: bigint,
  tokenProgram?: string
): Promise<void> {
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Invalid Surfpool token amount")
  const params = [owner, mint, { amount: Number(amount) }]
  if (tokenProgram) params.push(tokenProgram)
  await call(rpcUrl, "surfnet_setTokenAccount", params)
}
