# Hugetail review · Short pool and keeper execution

15 December 2026 · Local working tree at `b5c6dc1`, including pending flash-cover, keeper and simulation changes. The locally recorded `origin/main` was 15 commits ahead and includes different feed code. This review concerns the checkout that contains the flash work.

**Decision — keep the event trigger and atomic settlement design for research. Keep funded public trading disabled.** Earlier observations can protect Short and Leveraged Earn holders on a rally. Physical covers make the hedge track the claims. Neither feature supplies missing collateral, guarantees liquidity, or specifies who absorbs an unpaid stock loan.

## What changes the outcome

I split the keeper experiment into four treatments to separate timing from settlement. All four used the same funded AAPLx fixture, $13,500 of wallet subscriptions, entry inventory, fees and withdrawal order. Prices went from $100 to $115, $125, $140 and $160 at three-second intervals. The slow case saw only the last price after the opening. The fast case published each step. A book cover updates the model. An atomic cover trades with a funded fixture maker.

| Observations | Cover | Short junior NAV after rally | Leveraged Earn NAV after rally | Assets less claims before exits | Assets less claims after exits |
|---|---|---:|---:|---:|---:|
| Last only | Book | $0.000 | $0.644 | −$87 | −$285 |
| Last only | Atomic | $0.000 | $0.581 | −$92 | −$335 |
| Every step | Book | $0.328 | $1.000 | −$897 | −$1,093 |
| Every step | Atomic | $0.309 | $1.000 | −$92 | −$328 |

The fast book case credits the long pool with stock it never bought. That stock then appreciates, adding claims without the matching gains. At the same cadence, physical settlement reduced the final deficit by **$766**. At the same atomic execution quality, earlier observations preserved the Leveraged Earn claim and $0.309 per short share, while the aggregate deficit improved by only **$7**. These are different objectives.

All four funded fixtures started about $64 short because the subscription budget included acquisition costs while the books credited more inventory. Terminal sales and fees also matter. The deficit includes genesis claims, even though those shares were never issued as SPL tokens. A paid wallet can coexist with impaired seed capital.

### How the actual keeper behaved

I replaced the experiment's scheduler in a temporary harness with `MarketKeeper.applyFeed` and the local SVM bridge, without an executor, as configured in `hub.ts`. I set the initial publication and carry clocks to the opening time. With a fresh observation every three seconds it published $115, $140 and $160, skipped $125, and recorded three `legacy_rebalance` covers. Short NAV ended at $0.328 and Leveraged Earn at $1. With the reference held for ten seconds while the DEX price moved at every step, it published only $160. Short NAV ended at zero and Leveraged Earn at $0.644. The experiment uses synthetic clocks and prices. It measures control flow, not live network latency.

### When the strategy loses

- **Gap or unavailable venue.** In the local funded atomic run a direct +60% gap wiped the junior and cost Leveraged Earn 41.9%. Failed routes until the last step produced the same result. In the [saved fork results](keeper-fork.json) the corresponding direct gap cost Leveraged Earn 37.4% and left 0.075047 AAPLx of debt. The fork rally used fixture makers for the first two fills and Jupiter on the fork for the last.
- **Reversal.** The $100 → $115 → $125 → $100 path cost the early atomic junior 14.1%. The slow policy did nothing and finished flat. Buying back high reduces exposure to the subsequent fall. Fees add to that loss.
- **Partial execution.** Four successful partial covers in the shallow fixture left leverage at 4.50×. A separate +40% one-step replay with 100 bp stock impact and 10 bp USDY slip left leverage at 6.00× and modeled collateral at 158.58% after a full requested emergency fill. The program still requested 9.590498 more shares of cover.
- **Liquidity versus solvency.** The mid-rally $8,100 senior request paid zero on the funded atomic path before the fixture liquidated assets. Separately, the [settlement grid](settlement.md) had $1,277 of positive marked coverage and $14,267 of outstanding wallet claims in the venue outage with a $1,350 reserve. A combined stock doubling, USDY depeg and expensive exit left a $2,208 deficit even with that reserve.

## Priority 1 · Make every claim and balance collectible

### 1. The default app still settles on the books

[Hub creation](../apps/api/src/hub.ts#L60) passes no executor. [Maintenance](../apps/api/src/keeper.ts#L379) falls through to the legacy instruction. [Launch](../apps/program/scripts/launch-market.mjs#L300) tops up the demo USDC vault but does not set up and fund physical cover vaults. [Wallet buys and sells](../apps/program/src/instructions/trade.rs#L156) move USDC and tranche tokens. [Stock borrowing and short exits](../apps/program/src/instructions/tranche_ops.rs#L259), [recall](../apps/program/src/instructions/tranche_ops.rs#L146), [long rebalances, legacy short rebalances and carry](../apps/program/src/instructions/rebalance.rs#L20) independently change inventory on the books. Legacy rebalances remain available even after cover vaults exist.

The [experiment](../apps/program/scripts/keeper-experiment.mjs#L407) grants fork-only allowances for acquisition and liquidation. The atomic cover itself uses the market signer. Those allowances make the full wallet lifecycle possible in the fixture. The app still needs its own acquisition and liquidation instructions.

**Fix first.** Give a funded market a distinct on-chain mode. Require actual receipts on every inventory-changing path. Disable bookkeeping-only alternatives for that mode. Reconcile actual stock, USDY and cash against each allocation, with a named owner for seed capital and rounding residuals. Charge execution costs when issuing or redeeming shares. If using a principal trading desk, explicitly fund, margin and mark its obligations. A numerical reserve is insufficient.

### 2. The long pool counts the full stock loan even when repayment is impossible

[Long TVL](../apps/program/src/math.rs#L221) values spot plus lent stock at the oracle. [Short equity](../apps/program/src/math.rs#L281) bottoms at zero. Once the debt exceeds realizable collateral, the short side drops the negative equity and the long side keeps the full receivable. The senior haircut is then based on overstated assets. The first loss on the long side can fall on long juniors before affecting seniors.

At the initial mix, $100 of debt has $175 of collateral, $25 of Leveraged Earn and $50 of junior equity. With flat USDY and no friction, a +50% jump consumes junior equity. At +75%, all short-side equity is gone. At +80%, $5 of the loan is already uncovered. These are opening-state thresholds. At 2.5× junior leverage, the junior cushion is only 40% of debt. At the 3.375× upper band it is about 29.6%. The 175% seed ratio does not persist as deposits, withdrawals and leverage change.

**Fix.** Mark the loan at recoverable value after close costs and enforceable backstop funds, bounded by face value. Deduct the shortfall once, across the agreed loss waterfall. Define how a wiped series terminates, how existing shares settle and when a new series can open. [Zero-NAV opens fail](../apps/program/src/instructions/tranche_ops.rs#L268) and [zero debt disables automatic re-levering](../apps/program/src/math.rs#L499). Avoid silently reviving depleted shares with new capital.

### 3. Atomic transfers need isolated settlement accounting

The strongest existing controls are the on-chain trigger, paired instructions, vault identity checks, actual received stock, and rollback on underfill. [Solana transaction atomicity](https://solana.com/developers/docs/core/transactions) applies to the instructions within a transaction. The price publication is separate, which usefully preserves the mark if a venue fails.

[Begin and finalize](../apps/program/src/instructions/flash_cover.rs#L225) store the in-flight flag on a companion account. Other market operations do not consult that flag. [Internal settlement](../apps/program/src/instructions/flash_cover.rs#L452) measures the shared subscription vault's net USDC increase. The amount of debt retired is capped, while the entire increase is credited to the long buffer and used in the USDY spending bound. A net cash change alone cannot establish that all proceeds belong to this cover. This is an accounting design finding. I did not attempt an exploit.

**Fix.** Use a dedicated proceeds account, isolate the market during the cover, and reconcile the same market revision and prices at finalization. Tie the allowed spend and long credit to debt actually retired plus the agreed fee. Return any excess separately. Enforce isolation in market state because [instruction introspection](https://solana.com/developers/docs/core/instructions/instruction-introspection) sees only top-level instructions.

[DEX protection](../apps/program/src/instructions/flash_cover.rs#L400) also deserves tightening. At 100 bp impact and 10 bp USDY slip the maximum spend is 5.1% over the higher reference price, reaching 15% in stress. The 200 bp keeper routing preference is separate. The keeper chooses minimum output. Use independent, size-specific execution limits, explicit compensation and a distinct emergency budget. Require an observable reduction in risk for partial fills.

## Priority 2 · Make the keeper converge to a safe state

### 4. Observation time and execution time are different clocks

[The price client](../apps/api/src/coingecko.ts#L235) requests prices without upstream timestamps. [Feed assembly](../apps/api/src/coingecko.ts#L314) labels local receipt time as the observation. The new freshness checks correctly reject repeated timestamps and stale publishes, but another HTTP success can attach a newer time to an old price. A two-second poll cannot create a two-second reference feed. The app caches spot for ten seconds, normally throttles publication for twelve and waits for depth requests. DEX depth may outlive its quote, and an unavailable large quote defaults to 125 bp, below the stress threshold.

Use [CoinGecko's per-asset update time](https://docs.coingecko.com/reference/simple-price), expire stock, USDY, price and depth independently, and reject unknown liquidity for increases in risk. Track source → fetch → publication → fill, including missed observations. Test halts, thin after-hours markets, reference/venue basis and reopening gaps. Define how to handle an unavailable executable price, following [oracle availability and execution guidance](https://docs.pyth.network/pro/best-practices). Keep synthetic shocks and paper desk actions isolated from funded signing. The current API binds locally and [refuses a normal mainnet connection](../apps/api/src/solana.ts#L303).

### 5. A successful fill can leave a second trigger active

[The emergency branch](../apps/program/src/math.rs#L640) solves for 160% collateral before execution cost or requests a full unwind near junior exhaustion. It returns before checking the junior leverage target. [The keeper](../apps/api/src/keeper.ts#L363) processes long maintenance first, then stops after a successful cover. Another poll may resume later. A long failure can skip short maintenance entirely. [Polling](../apps/api/src/hub.ts#L96) discards individual rejected results and skips overlapping ticks. A later observation can arrive before the earlier risk is resolved.

For debt value D, vault V, junior equity J, cost c per dollar of principal and cover x, the post-fill quantities before rounding are D − x, V − (1 + c)x and J − cx. A 1.6× collateral target needs x ≥ (1.6D − V)/(0.6 − c). A leverage ceiling L needs x ≥ (D − LJ)/(1 − Lc). Use both when the denominators are positive and the junior remains solvent. If infeasible, switch to explicit loss resolution. Use the actual execution curve for nonconstant costs.

**Keeper policy.** Publish the observation independently. On a breach, restrict risk-increasing flows and price-sensitive exits until the exposure is reconciled. Prioritize emergency cover, size from executable liquidity, then recompute both limits after each fill with bounded retries. Track residual debt, time outside the band, failed routes and unfilled size. Distinguish a confirmed fill from a failed state refresh. Fetch fresh state after a competing fill. Alert on persistent breaches. A cash settlement also needs a policy for restoring the stock exposure owed to long holders.

### 6. Exposure caps and adaptive leverage need stronger invariants

- [The bridge](../apps/api/src/solana.ts#L534) has an update-caps instruction. [The keeper](../apps/api/src/keeper.ts#L326) only applies the feed caps in paper mode. [Re-levering](../apps/program/src/math.rs#L575) checks borrow room and desk cash but omits the USD debt cap used on opens. In the TypeScript model with 100 stock units, 10 lent, a fixed 2× target and a $1,000 cap, a $100 → $80 move followed by long and short maintenance produced $1,400 debt. With 30 initially lent the long sale alone left 30 of approximately 50 units lent, or 60%. Enforce caps after every relevant transition or explicitly treat them as entry limits with a recovery policy.
- [EWMA](../apps/program/src/math.rs#L177) uses a one-hour minimum return interval and a one-basis-point minimum update weight. Starting at 26% annualized volatility, the same 10% jump at 12 seconds versus one hour gave 27.13% versus 51.66% and targets of 1.9166× versus 1.5×. Unchanged sub-minute ticks skip the update while still advancing the reference timestamp. Separate the volatility sampling clock from liveness. Validate on irregular ticks and real gaps before relying on the daily calibration.
- [USDY carry](../apps/program/src/math.rs#L740) uses balances at accrual time. A cover or subscription between mark and accrual changes the quantity credited for the prior interval. The long cash buffer also earns modeled USDY appreciation without proof of investment. Checkpoint before changes in principal, accrue only on actual holdings and retain sub-index rounding remainders.

## User-facing issues and test quality

- [Senior quotes and wallet values](../apps/api/src/keeper.ts#L575) use the full index even when the program pays the lower [recoverable NAV](../apps/program/src/math.rs#L137). [The order builder](../apps/api/src/hub.ts#L249) allows 3% sell slippage. A $1 index and $0.90 recoverable NAV produce a $0.97 minimum that prevents the exit. Quote mints and redemptions separately, include exit costs, and distinguish marked value from immediately available cash.
- [The app](../apps/web/src/App.tsx#L44) favors the DEX display price while trades use the oracle. Show the settlement mark, quote age, debt and whether a cover remains outstanding. [Paper short entry and exit](../apps/api/src/engine.ts#L822) omit conversion friction included in Rust. Run common vectors against both implementations, including rejected trades and rounding.
- [Keeper experiments](../apps/program/scripts/keeper-experiment.mjs#L960) use a custom scheduler and custom venue code. The shallow case retries at the known fixture limit, while the app proposes half size. The experiment's atomic branch skips re-levering. Its old baseline does not represent today's event-aware book keeper. A few local confirmations cannot establish production latency. Test the actual keeper against recorded input streams and independent venue quotes.
- [Fixture pricing](../apps/program/scripts/keeper-experiment.mjs#L834) limits maker payment to available USDY while still returning the requested stock. In additional +80% and +100% one-step runs this implied the same $176.12 all-in fill at both $180 and $200 marks. Limiting stock delivery to affordable quantity at the specified 100 bp impact and 10 bp conversion cost left **1.007866** and **4.034380** shares unpaid, about **$181** and **$807** at mark, with less than $0.001 physical USDY value left. These are additional scenarios beyond the standard keeper grid.
- [The race test](../apps/program/tests/test_flash_cover.rs#L466) accepts any error and omits a returning swap in the second transaction. Assert the exact failure at the intended instruction and state preservation. Add invariants for collectible loan value, each physical balance, total claims after costs, residual exposure and time to liquidate. Include tests where wallets request cash before external liquidation. The historical sweep inputs and runner behind the README's five-year tuning claims were absent from this checkout.

## Verification and scope

`pnpm typecheck` passed for all three apps. `pnpm test` passed all 12 Rust tests. I reran both offline simulations. All 24 keeper summaries and 60 settlement ending records matched the saved local results. The rebuilt program hash matched the keeper artifact. The older settlement artifact had a different binary hash despite matching ending records. I reviewed saved fork data without rerunning a live fork.

To reproduce the baseline locally after building the program, run the following from the project root.

```sh
node apps/program/scripts/keeper-experiment.mjs --output=/tmp/keeper-review.json
node apps/program/scripts/stress-settlement.mjs --output=/tmp/settlement-review.json
```

For the timing comparison, I used temporary copies of the keeper harness, held custody at funded, selected the existing versus atomic execution branches independently of the every-step versus 12-second publication condition, and kept the final observation in all treatments. For the additional jumps I replaced the path with a single 15-second step, held USDY at $1.15, set the venue price equal to the mark before costs and capped fill quantity at physical USDY value divided by the all-in ask, rounded down with the fixture's ten-unit USDY rounding allowance. The model-only cap and volatility checks used the TypeScript engine. This is an engineering and economic review of a prototype. It does not certify security or estimate probabilities of loss.
