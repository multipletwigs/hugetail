# Hugetail

RWA long and short mirror markets on Solana: a React app (`apps/web`), an API and keeper (`apps/api`), and an Anchor v2 program (`apps/program`).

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

`pnpm dev` starts a local mainnet fork, deploys the program, launches the NVDAx, AAPLx and TSLAx markets, then runs the API and web app. Open the URL Vite prints, connect a wallet and use the faucet for USDC. Ctrl+C stops everything.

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
| DEX price | `/onchain/simple/networks/solana/token_price` | The program compares it with the oracle price. A gap above 100 bps turns off internal settlement. |
| Pool liquidity | the same call, with `include_total_reserve_in_usd` | The depth estimate, which sets the caps and the fees. |
| 30-day volatility | `/coins/{id}/market_chart` | The starting EWMA variance. |
| Chart history | `/coins/{id}/market_chart` and pool OHLCV | The price chart. |

CoinGecko has no swap quote, so the keeper estimates depth. Each market config has a `depth` anchor: the price impact of a $1k and a $50k buy, measured once, and the pool liquidity at that time. The keeper scales this anchor with live liquidity. Half the liquidity gives twice the impact. More liquidity can lower the impact by half at most. A market without an anchor uses a constant-product estimate from liquidity alone. This estimate is very conservative for xStocks, so the caps are small.

USDY swap slippage stays at the 10 bps default, because CoinGecko gives no USDY swap quote.

## Tuned Mechanism Parameters & Justifications

Every default in `apps/program/src/constants.rs` (mirrored in `apps/api/src/engine.ts`) is calibrated against two empirical datasets: **live Solana mainnet DEX depth** (`AAPLx`, `USDY`, `USDS` BUY/SELL sweeps) and **1,506 real trading days (`2020–2026`, Open + Close)** capturing overnight and earnings gaps with real asymmetric slippage.

| Parameter | Value | Why this value (empirical justification) |
|---|---|---|
| **Long Target CR & Band** | `150%` target · **`135%–165%`** (`2.54×–3.86×` band) | `150%` sets `3.0×` entry leverage (`λ = CR / (CR − 1)`). In a 5-year unbroken `AAPL` sweep (`2022–2026`), `135%–165%` beat tighter bands (`145.5%–155.6%`, `2.8×–3.2×`) on both return (`+60.3%` vs `+55.2%`) and friction (`33` trades / `$2,157` slip vs `183` trades / `$2,972` slip) with `$0` Senior bad debt even on `NVDA` (`-51.4%` in 2022). |
| **Long Leverage Fee & Yielding Buffer** | `6.0%` APR on **`S − B`** · Buffer `B` accrues live `USDY` yield | Charging `6%` on the full senior claim `S` while `B` sat idle at `0%` caused most of 5-year `xAAPL-L` loss (`-88.7%`). Charging only on the net stock-financed claim `S − B` and accruing real T-bill appreciation to `B` flips 5-year `xAAPL-L` positive (`+60.3%` with real slippage) and eliminates `NVDA` 2022 Senior bad debt (`$0`). |
| **Long Withdrawal CR Floor** | `post_CR ≥ 135%` on `redeem_long` | Panic-outflow stress tests (`50%` Long Junior redemptions across 2022 drawdowns) showed ungated `redeem_long` dropped `AAPL` `MinLCR` to `107.9%` and spiked `NVDA` Senior bad debt `+58%`. Gating at `135%` (with buffer fallback) stops early exiters from draining Senior protection mid-crash. |
| **Senior Insolvency Haircut & Exit Fee** | `min(senior_index, TVL / supply)` · `≤ 200 bps` exit slip fee | Pro-rata Senior NAV guarantees early redeemers cannot exit at par during a gap insolvency and dump 100% of the shortfall onto the last holder. Charging live impact (`≤ 200 bps`) when redemptions force spot sales prevents bank-run slippage socialization. |
| **Short Target CR & Leverage** | **`175%` CR** (`25%` `mUSDC` Mezz + `50%` `xRWA-S`) · **`1.5×–2.5×` EWMA** | `175%` CR gives `2.0×` Short leverage (`ℓ* = clamp(0.52 / σ, 1.5×, 2.5×)`), surviving `+50%` single jumps before Junior wipeout and `+75%` before Senior impairment. `2×` Short has the exact same volatility decay as `3×` Long (`½·2·3·σ² = ½·3·2·σ²`), whereas `5×` Short decays `>100%/yr` on `AAPL`. |
| **Short Hysteresis Band** | **`0.65×–1.35×` of `ℓ*`** (`1.3×–2.7×` at `ℓ* = 2×`) | Upgraded from `0.72×–1.25×` after 5-year `AAPL` & `+838.8%` `NVDA` sweeps: cuts 5-year slippage in **half** (`$449` vs `$888`), drops churn to `15` trades in 5 years (vs `240` for `0.90–1.10×`), improves 2025–26 chop returns by `+9.4%`, lifts 5-year `mUSDC` yield to `+40.8%`, and keeps `MinSCR = 164.0%` / `$0` bad debt on `+839%` `NVDA`. |
| **EWMA Variance Decay** | **Elapsed-time weighted** (`8% / day`, skip unchanged `<60s` ticks) | Fixed per-tick `8%` decay collapsed `σ` to its `8%` floor within minutes on 3-second ticks, pinning `ℓ*` at `2.5×`. Weighting `α` by `elapsed_secs / 86_400` keeps `σ` tied to market volatility rather than tick frequency. |
| **T-Bill Yield Waterfall** | **`50%` Senior / `35%` Mezz / `15%` Short Jr** of realized `USDY` gain | Fixed `4%` Senior carry + `10%` Mezzanine APR turned Short Junior carry negative whenever T-bill rates fell below `3.71%` (`(4% + 0.25·10%) / 1.75`). Splitting real `usdy_price_e6` appreciation proportionally eliminates the rate cliff (Short carry stays positive at `4.5%`, `2.0%`, and `0.5%` rates; `mUSDC` earns `2.45×` the T-bill rate). |
| **DEX-First Cover & Stage-2 CB** | DEX cover if impact **`≤ 200 bps`** · Stage-2 CB **`< 130%` CR** (unwinds to `160%`) | Routing routine covers (`~50–125 bps` on the DEX) to the DEX kept `100%` of 5-year capped Short covers on the DEX (`Int:0`) so the Long Pool stays in stock instead of cash. Stage-2 CB never deadlocks on oracle/DEX divergence, falling back to conservative `max(oracle, dex)` + live impact fee settlement. |
| **Internal Borrow Cap & Mezz Floor** | Borrow **`≤ 50%`** of Long RWA · Mezz withdraw **`≥ 150%` Short CR** | Keeps at least half of Long Pool stock unlent for spot liquidity; even under a maxed-out `50%` borrow + `75%` Long panic + `90%` `htUSD` bank run on 2022 `AAPL`, Forced Short Recall kept Senior bad debt at `$0` and `xAAPL-S` at `+54.7%`. |
| **Oracle Staleness Window** | **`150` Solana slots** (`~60s` @ `400ms`/slot) | Uses monotonic `Clock::slot` (immune to validator timestamp drift) to reject stale user trades *and* stale rebalances; EWMA & APR accrual still use wall-clock seconds (`Clock::unix_timestamp`). |
| **Dynamic Liquidity Caps** | `safe = 0.50 · Q₁%` · Long `safe / 0.30` · Short `min(safe, 0.5·Long)` · Tx `10%·Long` | Live DEX sweeps show `AAPLx` trades cleanly up to `$25k` (`0.75%` BUY) and hits a **hard cliff at `$150k` (`99.995%`)**. Halving `Q₁%` (~`$35k`) absorbs 50% CLMM tick flight during crashes (`~$58k` Long / `$17.5k` Short live cap). In 5-year sweeps, `$50k–$100k` caps ran at `<0.75%` total slippage and `$0` bad debt, whereas an uncapped `$1M` pool hit the cliff and took `$361k` Senior bad debt. |

