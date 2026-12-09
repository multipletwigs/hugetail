import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { createSolanaRpc } from "@solana/kit"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { createServer } from "node:http"
import { CoinGeckoError, getRiskReport, getTokenPrice, getTopXStocks, isMint } from "./coingecko.ts"

const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com")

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

const cgFailure = (err: unknown) =>
  err instanceof CoinGeckoError
    ? HttpServerResponse.json({ error: err.message }, { status: err.status })
    : HttpServerResponse.json({ error: "CoinGecko unavailable" }, { status: 502 })

// The price that goes into the pool calculation (P in V = C·P + U).
const price = HttpRouter.add(
  "GET",
  "/api/coingecko/price/:mint",
  Effect.gen(function* () {
    const { mint } = yield* HttpRouter.params
    if (!isMint(mint)) return yield* HttpServerResponse.json({ error: "Invalid Solana mint" }, { status: 400 })
    return yield* Effect.tryPromise({ try: (signal) => getTokenPrice(mint, signal), catch: (e) => e }).pipe(
      Effect.matchEffect({ onSuccess: (p) => HttpServerResponse.json(p), onFailure: cgFailure })
    )
  })
)

// Advice before investing: liquidity, volatility and drawdown turned into suggested limits.
const risk = HttpRouter.add(
  "GET",
  "/api/coingecko/risk/:mint",
  Effect.gen(function* () {
    const { mint } = yield* HttpRouter.params
    if (!isMint(mint)) return yield* HttpServerResponse.json({ error: "Invalid Solana mint" }, { status: 400 })
    return yield* Effect.tryPromise({ try: (signal) => getRiskReport(mint, 30, signal), catch: (e) => e }).pipe(
      Effect.matchEffect({ onSuccess: (r) => HttpServerResponse.json(r), onFailure: cgFailure })
    )
  })
)

// The largest tokenized stocks on Solana, with price and mint.
const xstocks = HttpRouter.add(
  "GET",
  "/api/coingecko/xstocks",
  Effect.tryPromise({ try: (signal) => getTopXStocks(10, signal), catch: (e) => e }).pipe(
    Effect.matchEffect({ onSuccess: (list) => HttpServerResponse.json({ xstocks: list }), onFailure: cgFailure })
  )
)

HttpRouter.serve(Layer.mergeAll(health, slot, price, risk, xstocks)).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 3001 })),
  Layer.launch,
  NodeRuntime.runMain
)
