import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { createSolanaRpc } from "@solana/kit"
import { Effect, Layer } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { createServer } from "node:http"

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

HttpRouter.serve(Layer.merge(health, slot)).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { host: "127.0.0.1", port: 3001 })),
  Layer.launch,
  NodeRuntime.runMain
)
