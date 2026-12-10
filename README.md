# Hugetail

Hugetail contains a React paper-trading app in `apps/web`, an Effect HTTP server and keeper in `apps/api`, and the Anchor program in `apps/program/`. The web app trades against the API, which prices each market from live CoinGecko and Jupiter feeds. The frontend adapts the Solana Foundation’s [React + Vite starter](https://github.com/solana-foundation/templates/tree/974f59206284e4590dd2d934a210bf2b109b07ad/kit/react-vite).

## Local development

From the repository root, use Node 24 or later and the pnpm version pinned in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the local URL printed by Vite. You start with $100,000 of paper cash and can buy or sell each market's long and short tokens and mint or redeem htUSD and mUSDC. The chart streams the Jupiter DEX price: it loads the range's history up to now and then follows the live feed.

Vite proxies `/api` to the Effect server on `127.0.0.1:3001`. The server exposes `GET /api/state` and `GET /api/stream` (every market plus the paper account, the latter as server-sent events), `GET /api/history`, `POST /api/trade`, `POST /api/account/reset`, `POST /api/shock`, `GET /api/health` and `GET /api/slot`, plus the wallet-trading routes described below. The paper account lives in the API process's memory and resets when it restarts. Set `COINGECKO_API_KEY` in the root `.env` to use CoinGecko Pro, and `SOLANA_RPC_URL` to use another devnet RPC endpoint.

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

Nothing in the program, API or web app names a specific asset. Each market is described by a JSON file in `apps/program/scripts/markets/`: the RWA's ticker, its CoinGecko id, the mainnet mint quoted on Jupiter, the demo token symbols and the seed balances. `aapl.json` is the market the program's demo scripts use.

The API serves every file listed in `MARKET_CONFIGS` (comma-separated; relative paths resolve against the repository root). `pnpm dev` defaults it to the NVDAx, SPYx and TSLAx markets; set it yourself, in the shell or the root `.env`, to serve others. The program scripts take the same file as `--market <path>`; the package scripts below pass the demo market.

To add a market for any mainnet token, pass its mint to the clone script:

```sh
pnpm --filter @hugetail/program market:clone --mint <mainnet mint address>
```

It reads the mint's decimals from mainnet and its ticker, name, price-feed id and 30-day volatility from CoinGecko, writes `apps/program/scripts/markets/<ticker>.json`, then creates the stand-in mints (fake RWA, fake USDC and the three tranche tokens) on `SOLANA_RPC_URL`, which defaults to devnet, signed by `SOLANA_KEYPAIR_PATH`. Add `--surfpool` to create them on a throwaway local validator instead, or `--config-only` to write just the config.

## Wallet trading on a cluster

By default the API runs paper markets. When a keeper key is set it drives the on-chain markets instead, and the web app swaps with the connected wallet: `buy` takes test USDC into the market's vault and mints tranche tokens to the wallet, and `sell` burns them and pays USDC back. The underlying RWA stays synthetic: the pools account for it at the oracle price and settle in USDC.

Launch the markets on a cluster where the program is deployed (devnet by default; the wallet at `SOLANA_KEYPAIR_PATH` becomes the authority, the keeper and the test-USDC mint authority):

```sh
pnpm --filter @hugetail/program market:launch --market scripts/markets/nvdax.json --market scripts/markets/spyx.json --market scripts/markets/tslax.json
```

Each market account is the PDA of the config's mainnet mint, so the command is safe to repeat. Then start the app with the same `SOLANA_RPC_URL` and `KEEPER_KEYPAIR_PATH=<that wallet>`. The keeper publishes prices on-chain every `ONCHAIN_PUBLISH_SECS` (12 by default). The wallet routes are `GET /api/wallet?address=`, `POST /api/faucet` (test USDC, plus a little fee SOL for an empty wallet), `POST /api/trade/build` (an unsigned swap for the wallet to sign) and `POST /api/trade/send`.

To try it without a cluster, `pnpm --filter @hugetail/program market:launch:surfpool` launches the three markets on a throwaway local validator and checks a buy and sell of every tranche. Add `--serve` to the underlying script to keep that validator running; it prints the environment to start the API with.

## Run the mint snapshot example on Surfpool

From the repository root:

```sh
pnpm --filter @hugetail/program demo:surfpool
```

The command builds the Anchor program and starts an embedded [Surfpool](https://solana.com/developers/docs/tools/surfpool/sdk/configuration) instance with an ephemeral funded payer. Surfpool reads the market's `dex.mint` from mainnet. The local `snapshot_mint` instruction reads its mint address and raw supply into a new program-owned account. The script checks that account against the mint, prints the local transaction signature, and shuts down the fork.

The example requires network access for the upstream read. Set `MAINNET_RPC_URL` to use a custom upstream endpoint. All writes go to the ephemeral local RPC.
