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
