// A read-only gateway check by default. The local container smoke test also exercises a real cover.
import assert from "node:assert/strict"
import { setTimeout as wait } from "node:timers/promises"

const origin = new URL(process.argv[2] ?? "http://127.0.0.1:3663")
const local = ["127.0.0.1", "localhost"].includes(origin.hostname)
const exercise = process.argv.includes("--shock")
if (exercise && !local) throw Error("Only simulate shocks on the local test instance")
async function read(path, body) {
  const response = await fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(110_000),
    ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})
  })
  assert.equal(response.status, 200, path)
  return response.json()
}
assert.equal((await read("/healthz")).ok, true)
const state = await read("/api/state")
assert.equal(state.chain.cluster, "surfpool")
assert.equal(state.chain.rpcUrl, undefined)
assert.equal(state.markets.length, 8)
for (const market of state.markets) assert.equal(market.rwaToken, market.symbol, market.id)
assert.ok(state.markets.every(m => m.coverMode === "atomic" && m.mode === "onchain" && m.walletTrading))
console.log("All eight markets have wallets and atomic coverage")
if (exercise) {
  const asset = data => data.markets.find(m => m.id === "nvdax")
  const before = asset(state)
  assert.equal(before.price.shockPct, 0)
  try {
    const start = Date.now()
    await read("/api/shock", { market: "nvdax", shockPct: 20 })
    while (Date.now() - start < 20_000) {
      const after = asset(await read("/api/state"))
      const fill = after.coverMetrics[0]
      if (fill?.outcome === "filled" && fill.txSignature && fill.txSignature !== before.coverMetrics[0]?.txSignature) {
        assert.ok(fill.filledRwa > 0)
        console.log("Atomic cover repaid", fill.filledRwa, after.symbol)
        break
      }
      await wait(1000)
    }
    assert.ok(Date.now() - start < 20_000, "No new flash cover")
  } finally {
    await read("/api/shock", { market: "nvdax", shockPct: 0 })
  }
}
