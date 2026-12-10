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

## Anchor v2 first program

The Rust workspace in `apps/program/` contains the [Anchor v2 first program](https://v2.anchor-lang.com/docs/v2/get-started/first-program/). Its `initialize` instruction creates a counter with a count of zero and records the payer as its authority.

With Rustup and the Agave 4.4.2 tools (`solana` and `cargo-build-sbf`) on your path, run:

```sh
cargo install anchor-cli --version '=2.0.0-rc.4' --locked
pnpm test
```

The program’s test script runs `anchor test`, builds the program, and executes the initialize transaction in LiteSVM. It checks the account size, count and authority using local test keypairs. The compiled program and IDL are written to `apps/program/target/deploy/` and `apps/program/target/idl/`.

## Market configs

Nothing in the program, API or web app names a specific asset. Each market is described by a JSON file in `apps/program/scripts/markets/`: the RWA's ticker, its CoinGecko id, the mainnet mint quoted on Jupiter, the demo token symbols and the seed balances. The bundled demo market is `apps/program/scripts/markets/aapl.json`.

The API needs `MARKET_CONFIG` to point at one of these files (relative paths resolve against the repository root). Set it in the root `.env`, or run `pnpm dev:aapl` to start everything with the demo market. The program scripts take the same file as `--market <path>`; the package scripts below pass the demo market.

To add a market for any mainnet token, pass its mint to the clone script:

```sh
pnpm --filter @hugetail/program market:clone --mint <mainnet mint address>
```

It reads the mint's decimals from mainnet and its ticker, name, price-feed id and 30-day volatility from CoinGecko, writes `apps/program/scripts/markets/<ticker>.json`, then creates the stand-in mints (fake RWA, fake USDC and the three tranche tokens) on `SOLANA_RPC_URL`, which defaults to devnet, signed by `SOLANA_KEYPAIR_PATH`. Add `--surfpool` to create them on a throwaway local validator instead, or `--config-only` to write just the config.

## Run the mint snapshot example on Surfpool

From the repository root:

```sh
pnpm --filter @hugetail/program demo:surfpool
```

The command builds the Anchor program and starts an embedded [Surfpool](https://solana.com/developers/docs/tools/surfpool/sdk/configuration) instance with an ephemeral funded payer. Surfpool reads the market's `dex.mint` from mainnet. The local `snapshot_mint` instruction reads its mint address and raw supply into a new program-owned account. The script checks that account against the mint, prints the local transaction signature, and shuts down the fork.

The example requires network access for the upstream read. Set `MAINNET_RPC_URL` to use a custom upstream endpoint. All writes go to the ephemeral local RPC.
