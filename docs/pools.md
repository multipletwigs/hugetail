# Pool mechanics and simulations

[Back to Hugetail](../README.md) · [Yield](https://hugetail.com/app#yield) · [Keeper log](https://hugetail.com/app#keeper)

## Why Leveraged Earn can show $0 available

The Short pool accepts deposits while it needs more collateral. At a 175% target, $10,000 of borrowed stock requires $17,500 of collateral. If the vault already holds $15,000, the remaining capacity is **$2,500 across all wallets**.

**Max** also accounts for your balance and the per-trade limit. The program checks capacity again when your transaction executes. If another deposit fills the gap, your order can fail. A fully covered pool or impaired xhtUSD backing closes new deposits. Redemptions must leave at least 150% collateral while debt remains.

## Where yield comes from

Long pays Earn a financing fee on the amount used to buy stock. The Short pool also shares eligible USDY gains. The default split per dollar is 50¢ to Earn, 35¢ to Leveraged Earn and 15¢ to Short. These are shares of gains. Each holder’s return depends on deposits, costs and losses.

The **Yield** tab estimates returns using [Ondo’s published USDY APY](https://ondo.finance/usdy). The slider changes the estimate only. The keeper credits gains using the [guarded USDY price from Coingecko](../apps/api/src/coingecko.ts). The demo uses test assets.

## What a cover does

When the keeper reduces Short debt, the Surfpool test maker returns stock or pays USDC to the Long pool. The [Anchor program](../apps/program/src/instructions/flash_cover.rs) checks the transfers and debt change in one transaction. If settlement fails, the transfers roll back. The price update is a separate transaction.

The maker has limited inventory. Restart the disposable fork to replenish it. Other trades and rebalances can update accounting balances without moving the corresponding stock. This can leave a gap between the books and the vaults. No live DEX order is placed.

## Replay the rebalance bands

Run `node scripts/replay-bands.mjs` with Node 24+ from the repository root. The [script](../scripts/replay-bands.mjs) requests 335 daily USD prices per token from [Coingecko’s historical chart API](https://docs.coingecko.com/reference/coins-id-market-chart-range). It checks for one price at midnight UTC every day from January 1 through November 30, 2026. If the public API cannot serve the full period, set `COINGECKO_API_KEY` in `.env` with access to that history.

The first price opens each position. At each subsequent price the model can trade once. It counts completed rebalances and records the highest leverage **after** each check. A daily sample misses intraday moves.

- **Long** uses the [paper engine](../apps/api/src/engine.ts) with 100 shares, a 150% collateral target and no stock on loan. It can buy only with cash from prior sales. AAPLx had zero trades with the wider band because the pool never needed to sell and started with no cash to buy.
- **Short** starts with $100 of equity and $200 of stock debt. Holding the target at 2× isolates the change from 72–125% to 65–135% of target. Outside the band, the model trades back to 2× at the observed price. It assumes available liquidity and omits the live volatility adjustment, borrowing limits and emergency rules.

Both experiments exclude fees, slippage, deposits, withdrawals and yield. They test how often the keeper trades and how far leverage drifts. The results cannot establish an optimal band or predict returns.

## Reproduce the simulations

From the [configured repository](../README.md#run-locally), run the cover test and compare a gradual rally with a sudden price jump.

```sh
pnpm test:cover
pnpm sim:keeper --output=/tmp/hugetail-keeper.json
```

Compare `gradual_rally` and `direct_gap` under `funded_event_atomic`. Look at remaining debt and the value of Short and Leveraged Earn after each move. Current scripts allocate $1,050 to Short and $450 to Leveraged Earn. Some older reports use $1,000 and $500.

The [market configurations](../apps/program/scripts/markets) record measured price impact and liquidity. Halving liquidity doubles estimated impact. Higher liquidity can reduce the estimate by up to half. Markets without measurements use a constant-product estimate. The model assumes 10 basis points of USDY slippage. On-chain markets enforce their configured caps.

See [wallet settlement stress results](../simulations/settlement.md) for AAPLx fork runs and reproduction steps.

## Original calibration

<details>
<summary>Parameter choices and historical simulations</summary>

The [original calibration notes](https://github.com/multipletwigs/hugetail/blob/b5c6dc1c65257fa7996051d38faefc39332e19d3/README.md) describe a five-year stock-price study. Its raw inputs are absent from this repo. The shorter replay above uses tokenized stock prices and tests the same band choices independently. See the [program constants](../apps/program/src/constants.rs) and [simulation engine](../apps/api/src/engine.ts) for current defaults.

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
