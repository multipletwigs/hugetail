# Hugetail

[Live site](https://hugetail.com) · [Trading terminal](https://hugetail.com/app#keeper) · [Direct Railway demo](https://surfpool-production-2a903d50.up.railway.app/app#keeper) · [Run locally](#run-locally) · [Deploy to Railway](#surfpool-on-railway)

Hugetail lets you go long or short on tokenized stocks on Solana. Each market pools the positions. A keeper uses Coingecko prices to adjust leverage for the whole pool, so holders never get individual margin calls.

[![Hugetail’s landing page shows a 3× long through a price drop and recovery](docs/screenshots/landing.png)](https://hugetail.com/#how)

**Why does the chart end at $82 when the stock is back at $100?** In this example the pool sold shares on the way down, so it held fewer shares during the recovery. You keep your tokens through a rebalance, but they can still lose their entire value.

## Try the demo

1. Open the [trading terminal](https://hugetail.com/app#keeper) and select **NVDAx**. The shared Surfpool fork can take a minute to start. Choose **Use demo wallet** for 10,000 test USDC and SOL for fees.
2. Select **Short** and buy a small position. Compare the current leverage with its target. Note the number of NVDAx shares borrowed under **Pool risk**.
3. In **Keeper log**, choose **Simulate +20%**. The borrowed shares now cost more to repay. Watch Short’s token value, collateral ratio and debt. If the move triggers a buyback, the borrowed share count falls.
4. Choose **Clear price shock** to resume the feed. The shock affects everyone on the fork and clears automatically after 45 seconds. Clearing it preserves completed trades.

[![The Surfpool terminal shows eight markets, NVDAx pool balances, the keeper log and the demo wallet](docs/screenshots/terminal.png)](https://hugetail.com/app#keeper)

This is an unaudited hackathon prototype. Use test funds only. The fork resets balances and positions when it restarts. It never sends orders to mainnet.

## Where the leverage comes from

Each market has two pools and four tokens. Here’s how the money moves in NVDAx.

| Position | What it funds | What the holder earns or risks |
| --- | --- | --- |
| **Long** · `xNVDA-L` | Combines Long capital with financing from Earn to buy NVDAx. | Amplified stock gains and losses. Long pays a financing fee and takes losses first. |
| **Earn** · `htUSD` | Provides the senior financing for Long. | Receives financing fees and a share of pool yield. Losses beyond Long’s equity can reduce principal. |
| **Short** · `xNVDA-S` | Borrows NVDAx from the Long pool and sells it. The proceeds stay in the Short pool as collateral. | Gains when NVDAx falls and takes losses first when it rises. |
| **Leveraged Earn** · `xhtUSD` | Adds collateral behind Short. | Receives a share of yield on the whole Short pool, including sale proceeds. Once Short equity runs out, further losses can reduce this deposit. |

**Long at 3×.** Long puts in $100 and Earn supplies $200. Together they buy $300 of stock. A 10% rise adds $30 to Long’s equity. A 10% fall costs Long $30. The pool owes Earn $200 in either case, before fees and rebalancing.

**Short at 2×.** Short puts in $100 and Leveraged Earn adds $50. The pool borrows and sells $200 of stock, bringing collateral to $350. If the stock rises 10%, buying it back costs $220. Short’s equity falls to $80 before fees and rebalancing. Leveraged Earn still has its $50 claim and shares in the yield on the full $350.

### When the keeper trades

[![NVDAx Long at 168.3% collateral and 2.46× exposure alongside Short at 171.6% and 1.77×](docs/screenshots/rebalancing.png)](https://hugetail.com/#rebalancing)

**Long** targets 150% collateral, or about 3× exposure. Below 135% the keeper sells stock for USDC. Above 165% it buys stock with available USDC. A higher collateral ratio means lower leverage. With no spare cash, Long can stay above the band and below 3× even while the keeper is running.

**Short** targets $175 of collateral per $100 of stock owed. Volatility sets a separate leverage target between 1.5× and 2.5×. At a 2× target, the keeper normally waits between 1.3× and 2.7×. Above that range it reduces debt. Below it the pool can borrow and sell more shares within its limits. Collateral below 130% or nearly exhausted Short equity triggers an emergency attempt to reduce debt.

## How Coingecko API is used

The [price feed](apps/api/src/coingecko.ts) supplies the [keeper](apps/api/src/keeper.ts) with the inputs for both pools. The reference price and the Solana DEX price are two views from the same provider. A gap can flag a thin market, but both feeds can fail together.

| Data | Coingecko endpoint | What it changes |
| --- | --- | --- |
| Stock and USDY prices | `/simple/price` | Values stock holdings and debt, updates token prices and measures eligible USDY gains. |
| Solana DEX price | `/onchain/simple/networks/solana/token_price` | A gap over 1% from the reference price blocks discretionary internal settlement. Emergency settlement remains available. |
| Pool liquidity | Same request with `include_total_reserve_in_usd` | Estimates price impact for trading costs and cover routing. |
| 30 days of daily prices | `/coins/{id}/market_chart` | Initializes the volatility estimate used to set Short leverage. |
| Price history and pool candles | Market chart and pool OHLCV endpoints | Draws the terminal chart. |

[Powered by Coingecko API](https://www.coingecko.com/en/api)

## How Solana is used

The [React terminal](apps/web) lets a browser wallet sign transactions against an [Anchor program](apps/program/src/lib.rs). Each market has a program-derived account, a USDC vault and four share mints. The program checks price freshness and pool limits before processing trades. The [API and keeper](apps/api) publish prices and submit rebalances.

On Surfpool a funded test maker can repay short debt in one Solana transaction. The token transfers and debt update either succeed together or roll back together. The demo models execution costs and some inventory changes. [Solana devnet](https://hugetail.vercel.app/app) uses separate test mints and balances, with book entries for rebalances.

## Run locally

### Prerequisites

- Node 24+ and the pnpm version pinned in `package.json`
- Rustup and the Agave 4.4.2 tools (`solana`, `cargo-build-sbf`)
- Anchor v2: `cargo install anchor-cli --version '=2.0.0-rc.4' --locked`
- Surfpool: `curl -sL https://run.surfpool.run/ | bash`

### Start the app

Run these commands from the repository root. The [example environment file](.env.example) lists optional keys. Set `COINGECKO_API_KEY` and `MAINNET_RPC_URL` in `.env` before starting if you have them. The public endpoints can hit rate limits.

```sh
test -f .env || cp .env.example .env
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

### Other commands

```sh
pnpm dev:paper                     # app only, paper markets in memory, no chain
pnpm test                          # program tests
pnpm typecheck && pnpm build       # check and build all three apps
pnpm --filter @hugetail/program market:clone --mint <mainnet mint> --config-only   # add a market config
```

## Pool mechanics and simulations

### Leveraged Earn capacity

Each market accepts new xhtUSD deposits only up to the gap between its short collateral target and the USDY already in the vault. With $10,000 of short debt, a 175% target and $15,000 in the vault, **Earn capacity left** is $2,500 across all wallets. The order ticket also applies the wallet balance and per-trade cap. The program rechecks the gross USDC amount at execution and rejects oversized orders in full. Swap costs can leave a small gap after a fill.

New markets start at the target. Opening a short can create demand. Select **Leveraged Earn** and check **Max** to see the available capacity. A fully covered pool or one with impaired xhtUSD backing accepts no new deposits. Changes in debt, prices, trades and covers can change availability. Existing balances stay in place and redemptions retain the short pool’s 150% collateral floor when there is debt. The cap does not guarantee a particular APR or prevent losses.

The local keeper and settlement scripts now use $1,050 short and $450 Leveraged Earn subscriptions within the same $13,500 budget. Older reports in `simulations/` used $1,000 and $500.

### Yield and flash covers

Open [Yield](https://hugetail.com/app#yield) under the chart. The Earn and Leveraged Earn tickets estimate gross APR and monthly and yearly dollar gains using [Ondo’s published USDY APY](https://ondo.finance/usdy) and current pool balances. Entering a mint or redemption previews the resulting position and pool size before execution costs. The slider overrides the rate for what-if scenarios. **Reset to Ondo** restores the issuer rate.

The API reads the issuer’s product page hourly, retries failures after five minutes and expires the last successful quote after 24 hours. Changes to the page format may make estimates unavailable. This display input never affects settlement. The keeper uses the guarded Coingecko USDY price for accrual.

At the default split, each $1 of eligible gains targets 50¢ for Earn, 35¢ for Leveraged Earn and 15¢ for Short. Long holders pay Earn holders a financing fee only on the amount used to finance stock purchases. The last observed credit shows the actual change in each yield index per token during this session. Fees, losses, caps and rounding can change the outcome.

Open [Keeper log](https://hugetail.com/app#keeper) and choose **Simulate +20%** on Surfpool. The hosted demo clears the shock automatically after 45 seconds. Use **Clear price shock** to end it earlier. Clearing resumes the feed and leaves completed trades in place. The current exposure determines whether the move triggers a cover.

The API initializes missing cover vaults on verified loopback Surfpool markets and funds them once. Each market uses a disposable test maker with limited stock and USDC inventory. The keeper publishes prices separately, then submits begin, token transfers and finalize together. The maker exchanges USDY for Token-2022 stock or pays USDC to the long pool for internal settlement. A failed swap rolls back its transfers and debt change. Paper markets continue using book rebalances.

The maker uses modeled prices and trading costs. There is no live DEX order. Entries, exits, re-leveraging, long rebalances and yield still model inventory changes, so physical vaults can diverge from the books. The keeper never tops up depleted vaults on restart. Use a fresh disposable fork for a clean demo.

Run `pnpm test:cover` to exercise the API keeper on an isolated offline SVM. For a separate scenario comparison, run `pnpm sim:keeper --output=/tmp/hugetail-keeper.json` and compare `gradual_rally` with `direct_gap` under `funded_event_atomic`.

### Price and depth data

The keeper estimates price impact from liquidity. A [market configuration](apps/program/scripts/markets) can store the measured impact of $1,000 and $50,000 buys alongside pool liquidity at the time of measurement. Halving liquidity doubles the estimated impact. Additional liquidity can reduce the estimate by at most half. For markets without measurements, the keeper uses a constant-product estimate from liquidity alone.

The demo models USDY swaps with 10 basis points of slippage. The depth model informs simulations. Hosted on-chain markets use the caps set in their market accounts.

See the [wallet settlement stress results](simulations/settlement.md) for the funded AAPLx fork runs, custody comparisons, and reproduction commands.

<details>
<summary>Parameter choices and historical simulations</summary>

The table records the original calibration experiments. Historical simulations use assumptions that can differ from the hosted demo. See the [program constants](apps/program/src/constants.rs) and [simulation engine](apps/api/src/engine.ts) for current defaults.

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

</details>

## Surfpool on Railway

[hugetail.com](https://hugetail.com) serves the site, API, keeper and a private Surfpool fork from one Railway service. Vercel manages DNS and redirects `www` to the root domain. [The Railway address](https://surfpool-production-2a903d50.up.railway.app/app#keeper) opens the same service. Demo wallets are stored separately for each site.

### Publish an update

Build from the repository root with the [local toolchain](#run-locally). The build stages the web assets, API, program binary and gateway in `dist/railway`. Upload only that directory. A restart clears the shared fork’s test balances.

```sh
pnpm build:railway
cd dist/railway
npx --yes @railway/cli status
```

For a first deployment, sign in with `npx --yes @railway/cli login` and run `npx --yes @railway/cli link` from the staged directory. For the hosted demo, confirm the linked project is `hugetail-surfpool`, environment `production` and service `surfpool`. Use one replica, enable sleep and set the health check to `/healthz`. Set `COINGECKO_API_KEY` and `MAINNET_RPC_URL` as private Railway variables. The process generates its own disposable keeper key.

```sh
# From dist/railway
npx --yes @railway/cli up . --path-as-root --no-gitignore --service surfpool --environment production --detach
cd ../..
```

Once the new deployment is online, verify it from the repo root. Substitute your own service URL for a separate deployment.

```sh
node scripts/check-railway.mjs https://hugetail.com
```

Only the HTTP gateway is public. The health check runs without starting Surfpool. The first API request wakes the fork, and three minutes without API traffic stops it.

### Test the container locally

For local validation with Docker, export the two provider variables first.

```sh
docker build --platform linux/amd64 -t hugetail-fork dist/railway
docker run --rm --platform linux/amd64 --memory=512m --cpus=1 -p 127.0.0.1:3663:8080 -e COINGECKO_API_KEY -e MAINNET_RPC_URL hugetail-fork
```

Check `/healthz` for gateway status without starting the fork. The `/api/state` route starts it. Confirm all markets report `coverMode: "atomic"`, then use **Simulate +20%** in the keeper log. The counterparty is a funded test maker. No trades are submitted to mainnet.

## Hosted devnet demo

[Open the terminal](https://hugetail.vercel.app/app) and choose **Use demo wallet** to get 10,000 test USDC and devnet SOL. The wallet is specific to this browser and site. Devnet balances are independent of the local fork. Use test funds only.

The [devnet program](https://explorer.solana.com/address/EU3PMsPthMybn8zjZQh9CwsyK9GapPLcj6J1JfvSwebz?cluster=devnet) uses separate SPL test mints for eight markets. [The manifest](apps/program/devnet.json) lists their public addresses. The mainnet xStock mints still identify the Coingecko feeds. The devnet program updates its books on rebalance. The funded atomic flash-cover test maker and shared price shocks run only on Surfpool.

Vercel calls the authenticated keeper route every minute. Active streams also check for updated prices. A trade can fail the program's freshness check between updates. The [keeper wallet](https://explorer.solana.com/address/ApiHPBrS3R9qgC1yZEnqwu68LwViPYnskFc3cgcGFs2C?cluster=devnet) pays transaction fees and funds the demo faucet. Refill it with devnet SOL before it runs out. The faucet stops below 0.15 devnet SOL to reserve fees for the keeper.

### Redeploy the devnet site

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
