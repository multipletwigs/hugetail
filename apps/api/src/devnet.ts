// HTTP adapter for the devnet site. The local Effect server retains the Surfpool-only controls.
import type { IncomingMessage, ServerResponse } from "node:http"
import { readFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { Hub, type TradeRequest } from "./hub.ts"
import type { MarketConfig } from "./marketConfig.ts"
import { PROGRAM_ID } from "./program.ts"
import { RANGES, type RangeKey } from "./history.ts"

type Request = IncomingMessage & { body?: TradeRequest & { wallet?: string; transaction?: string } }
let shared: Promise<Hub> | undefined
let updating: Promise<void> | undefined
let lastTick = 0
const funded = new Map<string, number>()

async function boot() {
  const { program, configs } = JSON.parse(readFileSync("markets.json", "utf8")) as {
    program: string
    configs: MarketConfig[]
  }
  if (program !== PROGRAM_ID || !process.env.KEEPER_SECRET_KEY_JSON ||
      !new URL(process.env.SOLANA_RPC_URL ?? "").hostname.includes("devnet")) {
    throw new Error("Invalid devnet configuration")
  }
  const hub = await Hub.create(configs)
  const state = hub.getState()
  if (state.chain?.cluster !== "devnet" || !state.markets.every(m => m.walletTrading)) {
    throw new Error("Devnet markets unavailable")
  }
  return hub
}

// Share work across simultaneous streams. The cron keeps the markets moving between visits.
async function update(hub: Hub) {
  if (updating) return updating
  if (Date.now() - lastTick < 10_000) return
  updating = hub.tick().then(() => { lastTick = Date.now() }).finally(() => { updating = undefined })
  return updating
}

export default function terminal(req: Request, res: ServerResponse) {
  return serveTerminal(req, res)
}

export async function serveTerminal(req: Request, res: ServerResponse, fork?: Hub) {
  const url = new URL(req.url ?? "/", "https://hugetail.invalid")
  const params = url.searchParams
  const route = params.get("route") ?? url.pathname.slice("/api/".length)
  const action = req.method + " " + route
  res.setHeader("Cache-Control", "no-store")
  function json(value: unknown, status = 200) {
    res.writeHead(status, { "Content-Type": "application/json" })
    res.end(JSON.stringify(value))
  }
  if (action === "GET keeper" && (!process.env.CRON_SECRET ||
      req.headers.authorization !== "Bearer " + process.env.CRON_SECRET)) {
    return json({ error: "Unauthorized" }, 401)
  }
  if (!["GET keeper", "GET state", "GET health", "GET stream", "GET history", "GET candles",
        "GET wallet", "POST faucet", "POST trade/build", "POST trade/send"].includes(action)) {
    return json({ error: "Unavailable on devnet" }, 404)
  }
  if (req.method === "POST" && (!req.headers["content-type"]?.startsWith("application/json") ||
      !req.body || Number(req.headers["content-length"]) > 6000)) return json({ error: "Invalid request" }, 400)
  try {
    const hub = fork ?? await (shared ??= boot().catch(err => { shared = undefined; throw err }))
    switch (action) {
      case "GET health": return json({ status: "ok", cluster: fork ? "surfpool" : "devnet", program: PROGRAM_ID })
      case "GET keeper":
        if (!fork) await update(hub)
        return json({ updated: hub.getState().markets.map(m => m.price.updatedTs) })
      case "GET state":
        if (!fork) await Promise.all([update(hub), hub.refreshUsdyYield()])
        return json(hub.getState())
      case "GET stream": {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform" })
        const push = () => { if (!res.destroyed) res.write("data: " + JSON.stringify(hub.getState()) + "\n\n") }
        const stop = new AbortController()
        res.on("close", () => stop.abort())
        const unsubscribe = hub.subscribe(push)
        try {
          push()
          void hub.refreshUsdyYield()
          const until = Date.now() + 80_000
          while (!res.destroyed && Date.now() < until) {
            if (!fork) await update(hub)
            if (!res.destroyed) res.write(": keepalive\n\n")
            await sleep(6000, undefined, { signal: stop.signal }).catch(() => {})
          }
        } finally {
          unsubscribe()
          res.end()
        }
        return
      }
      case "GET history":
      case "GET candles": {
        const market = params.get("market") ?? ""
        const range = (params.get("range") ?? "1d") as RangeKey
        if (!Object.hasOwn(RANGES, range)) return json({ error: "Unknown range" }, 400)
        const data = route === "history" ? await hub.history(market, range) : await hub.candles(market, range)
        if (!data) return json({ error: "Unknown market" }, 404)
        res.setHeader("Cache-Control", "s-maxage=30, stale-while-revalidate=60")
        return json({ market, range, ...data })
      }
      case "GET wallet": return json(await hub.wallet(params.get("address")))
      case "POST faucet": {
        const ip = String(req.headers["x-vercel-forwarded-for"] ?? req.headers["x-forwarded-for"] ?? "local").split(",")[0]
        const now = Date.now()
        for (const [key, expires] of funded) if (expires <= now) funded.delete(key)
        if (funded.has(ip)) return json({ error: "Please wait a minute before refilling." }, 429)
        funded.set(ip, now + 60_000)
        try { return json(await hub.faucet(req.body!.wallet)) }
        catch (err) { funded.delete(ip); throw err }
      }
      case "POST trade/build":
        if (!fork) await update(hub)
        return json(await hub.buildTrade(req.body!))
      case "POST trade/send": return json(await hub.sendTrade(req.body!.transaction))
    }
  } catch (error) {
    if (res.headersSent) { res.end(); return }
    const message = error instanceof Error ? error.message : ""
    const safe = /^(Invalid wallet address|This wallet used|The devnet faucet|Short capacity changed|Amount must be|The transaction|Leveraged Earn|This tranche)/.test(message)
    console.warn(action, error instanceof Error ? error.name : "error", message.replace(/https?:\S+/g, "[url]").slice(0, 100))
    json({ error: safe ? message : "Terminal request failed. Please retry in a few seconds." }, safe ? 400 : 503)
  }
}
