# Hugetail

Hugetail contains a React wallet UI in `apps/web`, an Effect HTTP server in `apps/api`, and a Rust counter program in `apps/program/`. The web app reads Solana devnet through the API. The counter runs locally in LiteSVM. The frontend adapts the Solana Foundation’s [React + Vite starter](https://github.com/solana-foundation/templates/tree/974f59206284e4590dd2d934a210bf2b109b07ad/kit/react-vite).

## Local development

From the repository root, use Node 24 or later and the pnpm version pinned in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the local URL printed by Vite. Use **Read current slot** to call the API and read the confirmed slot from devnet. A browser wallet is optional for this read. To exercise the wallet example, connect a Solana-compatible wallet using the wallet connection panel.

Vite proxies `/api` to the Effect server on `127.0.0.1:3001`. The server exposes `GET /api/health` and `GET /api/slot`. Set `SOLANA_RPC_URL` to use another devnet RPC endpoint for the server.

With the program toolchain installed, run `pnpm typecheck` and `pnpm build` from the root to check and build all three apps. Use `pnpm --filter @hugetail/program build` to build just the on-chain program.

## CoinGecko data

The API reads CoinGecko data for Solana tokens. The key stays on the server.

1. Set `COINGECKO_API_KEY` to use your key. The default plan is `pro` (the free Analyst access for hackathon builders).
2. Set `COINGECKO_PLAN=demo` if you have a Demo key.
3. Leave the key unset to use the public API. It has a low rate limit, and the risk route does not work without a key.

| Route | Key needed | What it returns |
|---|---|---|
| `GET /api/coingecko/price/:mint` | No | The USD price, market cap and 24h volume of a token. The pool uses this price as `P` in `V = C·P + U`. |
| `GET /api/coingecko/xstocks` | No | The 10 largest tokenized stocks on Solana (xStocks), with price, 24h change, market cap, volume and mint. |
| `GET /api/coingecko/risk/:mint` | Yes | Liquidity, 24h volume, 30-day volatility and maximum drawdown, turned into advice: a risk level, a maximum mint size, a target leverage and a pause flag. The advice does not move funds. |

## Anchor v2 first program

The Rust workspace in `apps/program/` contains the [Anchor v2 first program](https://v2.anchor-lang.com/docs/v2/get-started/first-program/). Its `initialize` instruction creates a counter with a count of zero and records the payer as its authority.

With Rustup and the Agave 4.4.2 tools (`solana` and `cargo-build-sbf`) on your path, run:

```sh
cargo install anchor-cli --version '=2.0.0-rc.4' --locked
pnpm test
```

The program’s test script runs `anchor test`, builds the program, and executes the initialize transaction in LiteSVM. It checks the account size, count and authority using local test keypairs. The compiled program and IDL are written to `apps/program/target/deploy/` and `apps/program/target/idl/`.

## Run the AAPLx example on Surfpool

From the repository root:

```sh
pnpm --filter @hugetail/program demo:surfpool
```

The command builds the Anchor program and starts an embedded [Surfpool](https://solana.com/developers/docs/tools/surfpool/sdk/configuration) instance with an ephemeral funded payer. Surfpool reads the [Apple xStock mint](https://explorer.solana.com/address/XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp) from mainnet. The local `snapshot_mint` instruction reads its mint address and raw supply into a new program-owned account. The script checks that account against the mint, prints the local transaction signature, and shuts down the fork.

The example requires network access for the upstream read. Set `MAINNET_RPC_URL` to use a custom upstream endpoint. All writes go to the ephemeral local RPC.
