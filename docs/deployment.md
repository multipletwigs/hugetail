# Development and deployment

[Back to Hugetail](../README.md) · [Local setup](../README.md#run-locally)

| Demo | Where it runs | What to expect |
| --- | --- | --- |
| [hugetail.com](https://hugetail.com) | Railway, shared Surfpool fork | Price shocks and a funded test maker. Balances reset on restart. |
| [Devnet setup](#solana-devnet-on-vercel) | Vercel, Solana devnet | Separate test mints and balances. Rebalances update the program’s books. |

## Local development

Use Node 24+ and the pnpm version pinned in [package.json](../package.json). For the local fork, install Rustup and Agave 4.4.2 with `solana` and `cargo-build-sbf`. Then install Anchor v2 and Surfpool.

```sh
cargo install anchor-cli --version '=2.0.0-rc.4' --locked
curl -sL https://run.surfpool.run/ | bash
```

Follow the [quick start](../README.md#run-locally). The demo wallet stays in the browser until you clear site data. Restarting the fork resets test balances. To launch only two markets, use the first command below in place of `pnpm dev`.

```sh
MARKET_CONFIGS=apps/program/scripts/markets/spyx.json,apps/program/scripts/markets/qqqx.json pnpm dev
```

| Command | Purpose |
| --- | --- |
| `pnpm test` | Run program tests |
| `pnpm typecheck && pnpm build` | Check and build all workspaces |
| `pnpm --filter @hugetail/program market:clone --mint <mainnet mint> --config-only` | Generate a market configuration |

## Surfpool on Railway

One service hosts the site, API, keeper and fork. Only the HTTP gateway is public. The first API request wakes the fork. Three minutes without API requests stops it. A redeploy resets the shared demo.

### Publish an update

Push to `main` to [deploy to Railway](https://github.com/multipletwigs/hugetail/actions/workflows/railway.yml). Changes to the apps, Surfpool container, scripts, workspace dependencies or workflow trigger a deployment. Markdown edits alone skip it. To redeploy the current version, choose **Run workflow** on `main`.

The workflow runs the JavaScript tests, checks the API, compiles the program with Agave and builds the web app. It uploads only `dist/railway` and checks all eight markets on hugetail.com. To rotate credentials, replace the GitHub Actions repository secret `RAILWAY_TOKEN` with a Railway project token for `hugetail-surfpool` → `production`. Keep the provider keys in Railway.

### Deploy manually

Build from the repo root. Upload only `dist/railway`, which contains the web assets, program binary, gateway and bundled API.

```sh
pnpm build:railway
cd dist/railway
```

On first use, run `npx --yes @railway/cli login` and `npx --yes @railway/cli link` here. Configure one replica, sleep and the `/healthz` health check. Set `COINGECKO_API_KEY` and `MAINNET_RPC_URL` as private Railway variables. The process creates a disposable keeper key.

Run `npx --yes @railway/cli status` to check the destination. The hosted demo uses project `hugetail-surfpool`, service `surfpool` and environment `production`.

```sh
npx --yes @railway/cli up . --path-as-root --no-gitignore --service surfpool --environment production --detach
cd ../..
```

Once the deployment is online, run the read-only check from the repo root. Substitute your own URL for a separate deployment.

```sh
node scripts/check-railway.mjs https://hugetail.com
```

### Domain and DNS

Vercel manages the DNS zone. The root ALIAS points to the hostname Railway supplies, and the verification TXT record proves ownership. Vercel redirects `www.hugetail.com` to the same path on `hugetail.com`. The Vercel devnet site remains separate.

If the service is healthy but the domain fails, compare Vercel’s authoritative answer with your local DNS result. A cached address can persist until its TTL expires.

```sh
dig @ns1.vercel-dns.com hugetail.com A +short
dig hugetail.com A +short
curl -fsSL https://www.hugetail.com/healthz
```

### Test the container locally

Export the two provider variables and run these commands from the repo root after building.

```sh
docker build --platform linux/amd64 -t hugetail-fork dist/railway
docker run --rm --platform linux/amd64 --memory=512m --cpus=1 -p 127.0.0.1:3663:8080 -e COINGECKO_API_KEY -e MAINNET_RPC_URL hugetail-fork
```

Run `node scripts/check-railway.mjs` in a second terminal. The default URL is `http://127.0.0.1:3663`.

## Solana devnet on Vercel

The [program](https://explorer.solana.com/address/EU3PMsPthMybn8zjZQh9CwsyK9GapPLcj6J1JfvSwebz?cluster=devnet) uses the [devnet market manifest](../apps/program/devnet.json). Vercel calls the authenticated keeper route every minute. Active streams also check prices. Trades can fail between updates if the on-chain price is stale.

The [keeper wallet](https://explorer.solana.com/address/ApiHPBrS3R9qgC1yZEnqwu68LwViPYnskFc3cgcGFs2C?cluster=devnet) funds fees and the faucet. Below 0.15 devnet SOL the faucet stops to reserve fees.

### Publish the devnet site

Set `HUGETAIL_PROGRAM_ID`, `SOLANA_RPC_URL` (devnet), `KEEPER_SECRET_KEY_JSON`, `COINGECKO_API_KEY` and `CRON_SECRET` in Vercel. Keep the upgrade authority local. Automatic Git builds are disabled for this project.

```sh
pnpm build:devnet
cd dist/devnet
npx vercel link --project hugetail --scope nightlyinks --yes
npx vercel deploy --prod --scope nightlyinks
```

Check `/api/health` and `/api/state` on the devnet site. Publishing the web app leaves the program unchanged.

### Upgrade the devnet program

Run from the repo root using the existing local deployment keys. The devnet feature selects the dedicated program address.

```sh
cd apps/program
cargo build-sbf --tools-version v1.58 --features devnet --sbf-out-dir target/devnet-v158
solana program deploy target/devnet-v158/hugetail.so --program-id .keys/devnet-program.json --keypair ../../.config/solana/id.json --url devnet --use-rpc
```

A compatible upgrade preserves existing markets. The launch script’s `--devnet --defaults` mode creates missing markets and replenishes test vaults. It uses the manifest’s program ID in `HUGETAIL_PROGRAM_ID`, a devnet `SOLANA_RPC_URL`, the admin’s `SOLANA_KEYPAIR_PATH` and the local `.keys/devnet-keeper.json`.
