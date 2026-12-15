# Hugetail

RWA long and short mirror markets on Solana: a React app (`apps/web`), an API and keeper (`apps/api`), and an Anchor v2 program (`apps/program`).

## Hosted devnet demo

[Open the terminal](https://hugetail.vercel.app/app) and choose **Use demo wallet** to get 10,000 test USDC and devnet SOL. The wallet is specific to this browser and site. Devnet balances are independent of the local fork. Use test funds only.

The [devnet program](https://explorer.solana.com/address/EU3PMsPthMybn8zjZQh9CwsyK9GapPLcj6J1JfvSwebz?cluster=devnet) uses separate SPL test mints for eight markets. [The manifest](apps/program/devnet.json) lists their public addresses. The mainnet xStock mints still identify the CoinGecko feeds. The devnet program updates its books on rebalance. The funded atomic flash-cover test maker and shared price shocks run only on local Surfpool.

Vercel calls the authenticated keeper route every minute. Active streams also check for updated prices. A trade can fail the program's freshness check between updates. The [keeper wallet](https://explorer.solana.com/address/ApiHPBrS3R9qgC1yZEnqwu68LwViPYnskFc3cgcGFs2C?cluster=devnet) pays transaction fees and funds the demo faucet. Refill it with devnet SOL before it runs out. The faucet stops below 0.15 devnet SOL to reserve fees for the keeper.

### Redeploy the site

Build from the repo root with Node 24. Deploy the staged directory only. The Vercel project skips automatic Git builds.

```sh
pnpm build:devnet
cd dist/devnet
npx vercel link --project hugetail --scope nightlyinks --yes
npx vercel deploy --prod --scope nightlyinks
```

Production environment variables are `HUGETAIL_PROGRAM_ID`, `SOLANA_RPC_URL` (devnet), `KEEPER_SECRET_KEY_JSON`, `COINGECKO_API_KEY` and `CRON_SECRET`. Keep the upgrade authority local. The hosted keeper key corresponds to the public keeper in the manifest. Check `/api/health` and `/api/state` after publishing.

### Upgrade the devnet program

The devnet feature selects the dedicated program address. A normal Anchor build targets the local program. The following command uses the existing local deployment keys from `apps/program`.

```sh
cd apps/program
cargo build-sbf --tools-version v1.58 --features devnet --sbf-out-dir target/devnet-v158
solana program deploy target/devnet-v158/hugetail.so --program-id .keys/devnet-program.json --keypair ../../.config/solana/id.json --url devnet --use-rpc
```

Existing markets survive a compatible upgrade. The launch script's `--devnet --defaults` mode creates missing markets and replenishes test vaults. It requires the manifest's program ID in `HUGETAIL_PROGRAM_ID`, a devnet `SOLANA_RPC_URL`, the admin's `SOLANA_KEYPAIR_PATH` and the local `.keys/devnet-keeper.json`.

## Surfpool on Railway

[Open the hosted keeper demo](https://surfpool-production-2a903d50.up.railway.app/app#keeper). Select **Simulate +20%** and watch the keeper log. Select **Clear price shock** to resume the feed.

This sandbox runs the site, API, keeper and a private Surfpool mainnet fork in a single Linux container. The fork uses disposable keys and test balances. Only the HTTP gateway is exposed. The gateway starts Surfpool on the first terminal visit, so the first connection may take a minute. It stops the fork after three minutes without API requests. All positions, balances and shocks reset when the fork stops. A price shock affects everyone on the fork for up to 45 seconds. Clearing it keeps completed trades. Devnet accounts are separate.

Run `pnpm build:railway` to stage the container in `dist/railway`. Use one replica. Set only `COINGECKO_API_KEY` and `MAINNET_RPC_URL` as private Railway variables. The program binary is included in the build. The keeper key is generated inside the process. Upload only the staged directory. The Railway service settings enable sleep and check `/healthz` on startup. From inside the staged directory, with the intended Railway project linked, run `railway up . --path-as-root --no-gitignore --service surfpool --environment production`. Verify from the repo root with `node scripts/check-railway.mjs https://surfpool-production-2a903d50.up.railway.app`.

For local validation with Docker, export the two provider variables first.

```sh
docker build --platform linux/amd64 -t hugetail-fork dist/railway
docker run --rm --platform linux/amd64 --memory=512m --cpus=1 -p 127.0.0.1:3663:8080 -e COINGECKO_API_KEY -e MAINNET_RPC_URL hugetail-fork
```

Check `/healthz` for gateway status without starting the fork. The `/api/state` route starts it. Confirm all markets report `coverMode: "atomic"`, then use **Simulate +20%** in the keeper log. The counterparty is a funded test maker. No trades are submitted to mainnet.

## Prerequisites

- Node 24+ and the pnpm version pinned in `package.json`
- Rustup and the Agave 4.4.2 tools (`solana`, `cargo-build-sbf`)
- Anchor v2: `cargo install anchor-cli --version '=2.0.0-rc.4' --locked`
- Surfpool: `curl -sL https://run.surfpool.run/ | bash`

## Run

```sh
cp .env.example .env    # fill in the keys you have; all are optional
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` starts a local mainnet fork, deploys the program, launches NVDAx, AAPLx, TSLAx, SPYx, QQQx, GOOGLx, METAx and CRCLx, then runs the API and web app. Open the URL Vite prints and go to `/app`. Ctrl+C stops everything.

Choose **Use demo wallet** in the order ticket to start with 10,000 test USDC and SOL for fees. The browser saves a non-exportable signing key in IndexedDB. Reloading the tab restores the same wallet. Disconnecting leaves the key in place for the next demo. Clearing site data removes it, and restarting the local fork resets its balances and positions. Use test funds only.

You can also connect a browser wallet. The order ticket offers test funds when you have no USDC. The wallet panel lets you refill once a minute across all eight markets.

The **Markets** picker switches between the eight demo markets. Each has its own four tranche mints, price feed, pool balances and keeper. The terminal and paper mode share the same list. To run a smaller set, pass comma-separated paths relative to the repo root.

```sh
MARKET_CONFIGS=apps/program/scripts/markets/spyx.json,apps/program/scripts/markets/qqqx.json pnpm dev
```

## Shorting demo

Open [the shorting walkthrough](http://localhost:5173/#shorting) on the Vite server. It works with the web app alone, without a wallet or a running keeper. Pick the $120 rally and run the cover. Then try the same rally with a failed swap to see what rolls back. The price change stays visible in both cases.

### Leveraged Earn capacity

Each market accepts new xhtUSD deposits only up to the gap between its short collateral target and the USDY already in the vault. With $10,000 of short debt, a 175% target and $15,000 in the vault, **Earn capacity left** is $2,500 across all wallets. The order ticket also applies the wallet balance and per-trade cap. The program rechecks the gross USDC amount at execution and rejects oversized orders in full. Swap costs can leave a small gap after a fill.

New markets start at the target. Open a short to create demand, then select **Leveraged Earn** and check **Max**. A fully covered pool or one with impaired xhtUSD backing accepts no new deposits. Changes in debt, prices, trades and covers can change availability. Existing balances stay in place and redemptions retain the short pool’s 150% collateral floor when there is debt. The cap does not guarantee a particular APR or prevent losses.

The local keeper and settlement scripts now use $1,050 short and $450 Leveraged Earn subscriptions within the same $13,500 budget. Older reports in `simulations/` used $1,000 and $500.

### Yield and flash covers

Open [Yield](http://localhost:5173/app#yield) under the chart. The Earn and Leveraged Earn tickets estimate gross APR and monthly and yearly dollar gains using [Ondo’s published USDY APY](https://ondo.finance/usdy) and current pool balances. Entering a mint or redemption previews the resulting position and pool size before execution costs. The slider overrides the rate for what-if scenarios. **Reset to Ondo** restores the issuer rate.

The API reads the issuer’s product page hourly, retries failures after five minutes and expires the last successful quote after 24 hours. Changes to the page format may make estimates unavailable. This display input never affects settlement. The keeper uses the guarded CoinGecko USDY price for accrual.

At the default split, each $1 of eligible gains targets 50¢ for Earn, 35¢ for Leveraged Earn and 15¢ for Short. Long holders pay Earn holders a financing fee only on the amount used to finance stock purchases. The last observed credit shows the actual change in each yield index per token during this session. Fees, losses, caps and rounding can change the outcome.

Open [Keeper log](http://localhost:5173/app#keeper) and choose **Simulate +20%** on a local Surfpool market. This overrides the shared demo price until **Clear price shock**. Clearing resumes the feed and leaves completed trades in place. The current exposure determines whether the move triggers a cover.

The API initializes missing cover vaults on verified loopback Surfpool markets and funds them once. Each market uses a disposable test maker with limited stock and USDC inventory. The keeper publishes prices separately, then submits begin, token transfers and finalize together. The maker exchanges USDY for Token-2022 stock or pays USDC to the long pool for internal settlement. A failed swap rolls back its transfers and debt change. Paper markets continue using book rebalances.

The maker uses modeled prices and trading costs. There is no live DEX order. Entries, exits, re-leveraging, long rebalances and yield still model inventory changes, so physical vaults can diverge from the books. The keeper never tops up depleted vaults on restart. Use a fresh disposable fork for a clean demo.

Run `pnpm test:cover` to exercise the API keeper on an isolated offline SVM. For a separate scenario comparison, run `pnpm sim:keeper --output=/tmp/hugetail-keeper.json` and compare `gradual_rally` with `direct_gap` under `funded_event_atomic`.

## Other commands

```sh
pnpm dev:paper                     # app only, paper markets in memory, no chain
pnpm test                          # program tests
pnpm typecheck && pnpm build       # check and build all three apps
pnpm --filter @hugetail/program market:clone --mint <mainnet mint> --config-only   # add a market config
```

## Price and depth data

Every market feed comes from the CoinGecko API. The keeper uses no other price source.

| Feed | CoinGecko endpoint | Use |
|---|---|---|
| Oracle price | `/simple/price` | The price every trade settles at. |
| DEX price | `/onchain/simple/networks/solana/token_price` | The program compares it with the oracle price. A gap above 100 bps disables discretionary internal settlement. The emergency path remains available. |
| Pool liquidity | the same call, with `include_total_reserve_in_usd` | The depth estimate, which sets the caps and the fees. |
| 30-day volatility | `/coins/{id}/market_chart` | The starting EWMA variance. |
| Chart history | `/coins/{id}/market_chart` and pool OHLCV | The price chart. |

CoinGecko has no swap quote, so the keeper estimates depth. Each market config has a `depth` anchor: the price impact of a $1k and a $50k buy, measured once, and the pool liquidity at that time. The keeper scales this anchor with live liquidity. Half the liquidity gives twice the impact. More liquidity can lower the impact by half at most. A market without an anchor uses a constant-product estimate from liquidity alone. This estimate is very conservative for xStocks, so the caps are small.

USDY swap slippage stays at the 10 bps default, because CoinGecko gives no USDY swap quote.

See the [wallet settlement stress results](simulations/settlement.md) for the funded AAPLx fork runs, custody comparisons, and reproduction commands.

## Tuned Mechanism Parameters & Justifications

Every default in `apps/program/src/constants.rs` (mirrored in `apps/api/src/engine.ts`) is calibrated against two empirical datasets: **live Solana mainnet DEX depth** (`AAPLx`, `USDY`, `USDS` BUY/SELL sweeps) and **1,506 real trading days (`2020–2026`, Open + Close)** capturing overnight and earnings gaps with real asymmetric slippage.

| Parameter | Value | Why this value (empirical justification) |
|---|---|---|
| **Long Target CR & Band** | `150%` target · **`135%–165%`** (`2.54×–3.86×` band) | `150%` sets `3.0×` entry leverage (`λ = CR / (CR − 1)`). In a 5-year unbroken `AAPL` sweep (`2022–2026`), `135%–165%` beat tighter bands (`145.5%–155.6%`, `2.8×–3.2×`) on both return (`+60.3%` vs `+55.2%`) and friction (`33` trades / `$2,157` slip vs `183` trades / `$2,972` slip) with `$0` Earn bad debt even on `NVDA` (`-51.4%` in 2022). |
| **Long Leverage Fee & Yielding Buffer** | `6.0%` APR on **`S − B`** · Buffer `B` accrues live `USDY` yield | Charging `6%` on the full senior claim `S` while `B` sat idle at `0%` caused most of 5-year `xAAPL-L` loss (`-88.7%`). Charging only on the net stock-financed claim `S − B` and accruing real T-bill appreciation to `B` flips 5-year `xAAPL-L` positive (`+60.3%` with real slippage) and eliminates `NVDA` 2022 Earn bad debt (`$0`). |
| **Long Withdrawal CR Floor** | `post_CR ≥ 135%` on `redeem_long` | Panic-outflow stress tests (`50%` Long Junior redemptions across 2022 drawdowns) showed ungated `redeem_long` dropped `AAPL` `MinLCR` to `107.9%` and spiked `NVDA` Earn bad debt `+58%`. Gating at `135%` (with buffer fallback) stops early exiters from draining Earn protection mid-crash. |
| **Earn Insolvency Haircut & Exit Fee** | `min(senior_index, TVL / supply)` · `≤ 200 bps` exit slip fee | Pro-rata Earn NAV guarantees early redeemers cannot exit at par during a gap insolvency and dump 100% of the shortfall onto the last holder. Charging live impact (`≤ 200 bps`) when redemptions force spot sales prevents bank-run slippage socialization. |
| **Short Target CR & Leverage** | **`175%` CR** (`25%` Leveraged Earn (`xhtUSD`) + `50%` `xRWA-S`) · **`1.5×–2.5×` EWMA** | `175%` CR gives `2.0×` Short leverage (`ℓ* = clamp(0.52 / σ, 1.5×, 2.5×)`), with Short equity exhausted at a `+50%` jump and Leveraged Earn exhausted at `+75%` before rebalancing, fees or yield. `2×` Short has the exact same volatility decay as `3×` Long (`½·2·3·σ² = ½·3·2·σ²`), whereas `5×` Short decays `>100%/yr` on `AAPL`. |
| **Short Hysteresis Band** | **`0.65×–1.35×` of `ℓ*`** (`1.3×–2.7×` at `ℓ* = 2×`) | Upgraded from `0.72×–1.25×` after 5-year `AAPL` & `+838.8%` `NVDA` sweeps: cuts 5-year slippage in **half** (`$449` vs `$888`), drops churn to `15` trades in 5 years (vs `240` for `0.90–1.10×`), improves 2025–26 chop returns by `+9.4%`, lifts 5-year `xhtUSD` yield to `+40.8%`, and keeps `MinSCR = 164.0%` / `$0` bad debt on `+839%` `NVDA`. |
| **EWMA Variance Decay** | **Elapsed-time weighted** (`8% / day`, skip unchanged `<60s` ticks) | Fixed per-tick `8%` decay collapsed `σ` to its `8%` floor within minutes on 3-second ticks, pinning `ℓ*` at `2.5×`. Weighting `α` by `elapsed_secs / 86_400` keeps `σ` tied to market volatility rather than tick frequency. |
| **T-Bill Yield Waterfall** | **`50%` Earn / `35%` Leveraged Earn / `15%` Short Jr** of realized `USDY` gain | Fixed `4%` Earn carry + `10%` Leveraged Earn APR turned Short Junior carry negative whenever T-bill rates fell below `3.71%` (`(4% + 0.25·10%) / 1.75`). Splitting real `usdy_price_e6` appreciation proportionally eliminates the rate cliff (Short carry stays positive at `4.5%`, `2.0%`, and `0.5%` rates; `xhtUSD` earns `2.45×` the T-bill rate). |
| **DEX-First Cover & Stage-2 CB** | DEX cover if impact **`≤ 200 bps`** · Stage-2 CB **`< 130%` CR** (unwinds to `160%`) | Routing routine covers (`~50–125 bps` on the DEX) to the DEX kept `100%` of 5-year capped Short covers on the DEX (`Int:0`) so the Long Pool stays in stock instead of cash. Stage-2 CB never deadlocks on oracle/DEX divergence, falling back to conservative `max(oracle, dex)` + live impact fee settlement. |
| **Internal Borrow Cap & Leveraged Earn Floor** | Borrow **`≤ 50%`** of Long RWA · Leveraged Earn withdraw **`≥ 150%` Short CR** | Keeps at least half of Long Pool stock unlent for spot liquidity; even under a maxed-out `50%` borrow + `75%` Long panic + `90%` `htUSD` bank run on 2022 `AAPL`, Forced Short Recall kept Earn bad debt at `$0` and `xAAPL-S` at `+54.7%`. |
| **Oracle Staleness Window** | **`150` Solana slots** (`~60s` @ `400ms`/slot) | Uses monotonic `Clock::slot` (immune to validator timestamp drift) to reject stale user trades *and* stale rebalances; EWMA & APR accrual still use wall-clock seconds (`Clock::unix_timestamp`). |
| **Dynamic Liquidity Caps** | `safe = 0.50 · Q₁%` · Long `safe / 0.30` · Short `min(safe, 0.5·Long)` · Tx `10%·Long` | Live DEX sweeps show `AAPLx` trades cleanly up to `$25k` (`0.75%` BUY) and hits a **hard cliff at `$150k` (`99.995%`)**. Halving `Q₁%` (~`$35k`) absorbs 50% CLMM tick flight during crashes (`~$58k` Long / `$17.5k` Short live cap). In 5-year sweeps, `$50k–$100k` caps ran at `<0.75%` total slippage and `$0` bad debt, whereas an uncapped `$1M` pool hit the cliff and took `$361k` Earn bad debt. |

