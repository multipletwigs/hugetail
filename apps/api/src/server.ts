import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { createSolanaRpc } from "@solana/kit"
import { Effect, Layer, Queue, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { existsSync } from "node:fs"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { SmallKeeper, type MarketActionRequest } from "./keeper.ts"
import { loadMarketConfig } from "./marketConfig.ts"

// Auto-load gitignored root .env BEFORE reading COINGECKO_API_KEY / SOLANA_RPC_URL / MARKET_CONFIG
const repoRoot = resolve(import.meta.dirname, "../../..")
const rootEnv = resolve(repoRoot, ".env")
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv)
}

const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com")
const keeper = await SmallKeeper.create(loadMarketConfig(repoRoot))
keeper.startPolling()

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

const marketSnapshot = HttpRouter.add(
  "GET",
  "/api/market",
  Effect.sync(() => keeper.getSnapshot()).pipe(
    Effect.flatMap((snapshot) => HttpServerResponse.json(snapshot))
  )
)

const sseEncoder = new TextEncoder()

const marketStream = HttpRouter.add(
  "GET",
  "/api/stream",
  Effect.sync(() => {
    const body = Stream.callback<Uint8Array>(
      Effect.fnUntraced(function* (queue) {
        const push = (snap: ReturnType<SmallKeeper["getSnapshot"]>) => {
          Queue.offerUnsafe(queue, sseEncoder.encode(`data: ${JSON.stringify(snap)}\n\n`))
        }
        push(keeper.getSnapshot())
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const unsubscribe = keeper.subscribe(push)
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

const keeperTick = HttpRouter.add(
  "POST",
  "/api/keeper/tick",
  Effect.tryPromise((signal) => keeper.tick(signal)).pipe(
    Effect.matchEffect({
      onSuccess: () => HttpServerResponse.json(keeper.getSnapshot()),
      onFailure: (err) => HttpServerResponse.json({ error: String(err) }, { status: 500 })
    })
  )
)

const keeperShock = HttpRouter.add(
  "POST",
  "/api/keeper/shock",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as { shockPct?: unknown }
    const pct = typeof body?.shockPct === "number" ? body.shockPct : 0
    yield* Effect.tryPromise(() => keeper.setShock(pct))
    return yield* HttpServerResponse.json(keeper.getSnapshot())
  }).pipe(Effect.catch((err) => HttpServerResponse.json({ error: String(err) }, { status: 400 })))
)

const keeperConfig = HttpRouter.add(
  "POST",
  "/api/keeper/config",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as { autoRebalance?: unknown }
    keeper.setConfig({
      autoRebalance: typeof body?.autoRebalance === "boolean" ? body.autoRebalance : undefined
    })
    return yield* HttpServerResponse.json(keeper.getSnapshot())
  }).pipe(Effect.catch((err) => HttpServerResponse.json({ error: String(err) }, { status: 400 })))
)

const marketAction = HttpRouter.add(
  "POST",
  "/api/market/action",
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest
    const body = (yield* req.json) as MarketActionRequest
    yield* Effect.tryPromise(() => keeper.runAction(body))
    return yield* HttpServerResponse.json(keeper.getSnapshot())
  }).pipe(Effect.catch((err) => HttpServerResponse.json({ error: String(err) }, { status: 400 })))
)

const routes = Layer.mergeAll(
  health,
  slot,
  marketSnapshot,
  marketStream,
  keeperTick,
  keeperShock,
  keeperConfig,
  marketAction
)

HttpRouter.serve(routes).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 3001 })),
  Layer.launch,
  NodeRuntime.runMain
)
