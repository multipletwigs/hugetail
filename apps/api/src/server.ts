import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { createSolanaRpc } from "@solana/kit"
import { Effect, Layer, Queue, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net"
import { resolve } from "node:path"
import { RANGES, type RangeKey } from "./history.ts"
import { Hub, type HubState, type TradeRequest } from "./hub.ts"
import { loadMarketConfigs } from "./marketConfig.ts"

// Node gives each address of a host 250ms to connect before trying the next, which is too short
// for some RPC endpoints and surfaces as ETIMEDOUT on startup.
setDefaultAutoSelectFamilyAttemptTimeout(2_000)

// Auto-load gitignored root .env BEFORE reading COINGECKO_API_KEY / SOLANA_RPC_URL / MARKET_CONFIGS
const repoRoot = resolve(import.meta.dirname, "../../..")
const rootEnv = resolve(repoRoot, ".env")
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv)
}

const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com")
const hub = await Hub.create(loadMarketConfigs(repoRoot))
hub.startPolling()

const health = HttpRouter.add("GET", "/api/health", HttpServerResponse.json({ status: "ok" }))

const slot = HttpRouter.add(
  "GET",
  "/api/slot",
  Effect.tryPromise((signal) =>
    rpc.getSlot({ commitment: "confirmed" }).send({
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(8000)])
    })
  ).pipe(
    Effect.matchEffect({
      onSuccess: (slot) => HttpServerResponse.json({ slot: slot.toString() }),
      onFailure: () => HttpServerResponse.json({ error: "Solana RPC unavailable" }, { status: 502 })
    })
  )
)

const errorMessage = (err: unknown): string => {
  const cause = (err as { cause?: unknown; error?: unknown })?.cause ?? (err as { error?: unknown })?.error ?? err
  return cause instanceof Error ? cause.message : String(cause)
}
const badRequest = (err: unknown) =>
  HttpServerResponse.json({ error: errorMessage(err) }, { status: 400 })

/** Every market's snapshot plus the paper account. */
const state = HttpRouter.add(
  "GET",
  "/api/state",
  Effect.sync(() => hub.getState()).pipe(Effect.flatMap((s) => HttpServerResponse.json(s)))
)

const sseEncoder = new TextEncoder()

/** Server-sent events: the full state on connect, then again after every poll and trade. */
const stream = HttpRouter.add(
  "GET",
  "/api/stream",
  Effect.sync(() => {
    const body = Stream.callback<Uint8Array>(
      Effect.fnUntraced(function* (queue) {
        const push = (s: HubState) => {
          Queue.offerUnsafe(queue, sseEncoder.encode(`data: ${JSON.stringify(s)}\n\n`))
        }
        push(hub.getState())
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const unsubscribe = hub.subscribe(push)
            const heartbeat = setInterval(() => {
              Queue.offerUnsafe(queue, sseEncoder.encode(": keepalive\n\n"))
            }, 15_000)
            heartbeat.unref()
            return () => {
              clearInterval(heartbeat)
              unsubscribe()
            }
          }),
          (cleanup) => Effect.sync(cleanup)
        )
      }),
      { bufferSize: 16, strategy: "sliding" }
    )
    return HttpServerResponse.stream(body, {
      contentType: "text/event-stream",
      headers: {
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no"
      }
    })
  })
)

/**
 * Chart series for a market up to now, on an even time grid: `/api/history?market=<id>&range=1h|1d|7d|30d`.
 * The client keeps extending it from the stream's ticks.
 */
const history = HttpRouter.add(
  "GET",
  "/api/history",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const params = new URL(req.url, "http://localhost").searchParams
    const market = params.get("market") ?? ""
    const range = params.get("range") ?? "1h"
    if (!Object.hasOwn(RANGES, range)) {
      return yield* HttpServerResponse.json({ error: "Unknown range" }, { status: 400 })
    }
    const series = yield* Effect.tryPromise(() => hub.history(market, range as RangeKey))
    if (!series) {
      return yield* HttpServerResponse.json({ error: "Unknown market" }, { status: 400 })
    }
    return yield* HttpServerResponse.json({ market, range, ...series })
  }).pipe(Effect.catch((err) => HttpServerResponse.json({ error: errorMessage(err) }, { status: 502 })))
)

/**
 * OHLC candles of a market's DEX price up to the live candle:
 * `/api/candles?market=<id>&range=1h|1d|7d|30d`. The client folds the stream's ticks into the last one.
 */
const candles = HttpRouter.add(
  "GET",
  "/api/candles",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const params = new URL(req.url, "http://localhost").searchParams
    const market = params.get("market") ?? ""
    const range = params.get("range") ?? "1d"
    if (!Object.hasOwn(RANGES, range)) {
      return yield* HttpServerResponse.json({ error: "Unknown range" }, { status: 400 })
    }
    const series = yield* Effect.tryPromise(() => hub.candles(market, range as RangeKey))
    if (!series) {
      return yield* HttpServerResponse.json({ error: "Unknown market" }, { status: 400 })
    }
    return yield* HttpServerResponse.json({ market, range, ...series })
  }).pipe(Effect.catch((err) => HttpServerResponse.json({ error: errorMessage(err) }, { status: 502 })))
)

const trade = HttpRouter.add(
  "POST",
  "/api/trade",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as unknown as TradeRequest
    yield* Effect.tryPromise(() => hub.trade(body))
    return yield* HttpServerResponse.json(hub.getState())
  }).pipe(Effect.catch(badRequest))
)

/** Wallet trading. Every route answers 400 when the markets are not live on a cluster. */
const wallet = HttpRouter.add(
  "GET",
  "/api/wallet",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const owner = new URL(req.url, "http://localhost").searchParams.get("address")
    return yield* HttpServerResponse.json(yield* Effect.tryPromise(() => hub.wallet(owner)))
  }).pipe(Effect.catch(badRequest))
)

const faucet = HttpRouter.add(
  "POST",
  "/api/faucet",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as { wallet?: unknown }
    return yield* HttpServerResponse.json(yield* Effect.tryPromise(() => hub.faucet(body?.wallet)))
  }).pipe(Effect.catch(badRequest))
)

/** `{ market, tranche, side, amount, wallet }` -> `{ transaction }`, unsigned and base64-encoded. */
const tradeBuild = HttpRouter.add(
  "POST",
  "/api/trade/build",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as unknown as TradeRequest & { wallet?: unknown }
    return yield* HttpServerResponse.json(yield* Effect.tryPromise(() => hub.buildTrade(body)))
  }).pipe(Effect.catch(badRequest))
)

/** `{ transaction }` signed by the wallet -> `{ signature }` once it has confirmed. */
const tradeSend = HttpRouter.add(
  "POST",
  "/api/trade/send",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as { transaction?: unknown }
    return yield* HttpServerResponse.json(
      yield* Effect.tryPromise(() => hub.sendTrade(body?.transaction))
    )
  }).pipe(Effect.catch(badRequest))
)

const accountReset = HttpRouter.add(
  "POST",
  "/api/account/reset",
  Effect.sync(() => {
    hub.resetAccount()
    return hub.getState()
  }).pipe(Effect.flatMap((s) => HttpServerResponse.json(s)))
)

/** Applies a simulated price move to one market: `{ market, shockPct }`. */
const shock = HttpRouter.add(
  "POST",
  "/api/shock",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as { market?: unknown; shockPct?: unknown }
    const pct = typeof body?.shockPct === "number" ? body.shockPct : 0
    yield* Effect.tryPromise(() => hub.setShock(String(body?.market ?? ""), pct))
    return yield* HttpServerResponse.json(hub.getState())
  }).pipe(Effect.catch(badRequest))
)

const routes = Layer.mergeAll(
  health,
  slot,
  state,
  stream,
  history,
  candles,
  trade,
  wallet,
  faucet,
  tradeBuild,
  tradeSend,
  accountReset,
  shock
)

HttpRouter.serve(routes).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: Number(process.env.PORT ?? "3001") })),
  Layer.launch,
  NodeRuntime.runMain
)
