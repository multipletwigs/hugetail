# AAPLx wallet settlement stress results

On December 13, 2026, Hugetail's compiled program completed 60 local SVM scenarios and three mainnet-fork comparisons. Buying inventory with subscriptions reduced the shortfall after a simulated 60% stock rally from $6,040 to $182 on the fork. A separately funded $1,350 cash reserve covered that difference. A larger combined shock exhausted the same reserve.

## Fork settlement

The opening stock price was set to $213.70 so the simulated 60% gap ended at the observed one-share Jupiter bid of $341.92. One wallet put $13,500 into the four tranches. The seed desk held 10 AAPLx and 1,946.24 USDY before those purchases. The program vault started empty. The wallet requested 90% of the entire senior supply, then exited short and Leveraged Earn, the remaining senior position and finally long. The runner retried outstanding positions after selling inventory.

| Treatment | Actual USDC paid to wallet | Final vault USDC | Remaining modeled claims | Assets less claims |
|---|---:|---:|---:|---:|
| Current program, followed by desk liquidation of seed inventory | $16,597.08 | $2,560.94 | $8,600.78 | −$6,039.84 |
| Subscriptions buy stock and USDY at entry | $16,597.08 | $8,418.48 | $8,600.78 | −$182.29 |
| Same purchases plus $1,350 sponsor cash | $16,597.08 | $9,768.48 | $8,600.78 | +$1,167.71 |

Under the current program, the first senior request paid $8,019. Across tranches the wallet received $9,231.36 before desk intervention. Its long redemption then required $7,365.72 against $4,268.64 of vault cash. Liquidating seed assets made that payout possible while leaving the seed capital impaired. The remaining $8,600.78 is the program's valuation of genesis tranche balances. Initialization records those balances without issuing SPL shares. All positive-value wallet shares had been redeemed. The short junior was worth zero and the Leveraged Earn share was worth about $0.643 immediately after the gap.

In the inventory treatments, a funded fixture market maker sold the desk 46.91157136 additional AAPLx and 2,955.682279 USDY against subscription USDC. The opening quote included 50 basis points of cost. The resulting 56.91157136 AAPLx sold for $19,364.10 and 4,901.917627 USDY sold for $5,651.47 in the reserved run. Both exits executed on the isolated mainnet fork using Jupiter routes and passed their 1% minimum-output limits. Each sale's input balance, quoted output, minimum, measured USDC delta, route, quote slot and local signature are in the [fork results](./settlement-fork.json). The opening price and entry fills are scenario inputs. The closing DEX transactions used forked market accounts. [Jupiter quote and swap interface](https://developers.jup.ag/docs/api-reference/swap/v1/swap)

## Stress grid

The grid used ten paths, two withdrawal orders and three custody treatments, starting at $200 per stock share and $1.15 per USDY. The table shows ending funded assets less **all** modeled tranche claims for the senior-first order, rounded to dollars. A positive number measures coverage at the final mark. With bids unavailable, it includes unsold inventory. The final column tracks outstanding positive-value wallet shares after the prescribed redemption attempts.

| Stock and liquidity scenario | Current | Inventory | Inventory + $1,350 | Outstanding wallet value with reserve |
|---|---:|---:|---:|---:|
| Flat | +$7 | −$186 | +$1,164 | $0 |
| −20% | +$2,021 | −$152 | +$1,198 | $0 |
| −45% | +$4,540 | −$110 | +$1,240 | $4 |
| +30% | −$3,014 | −$235 | +$1,115 | $0 |
| +60% | −$6,035 | −$285 | +$1,065 | $0 |
| +80%, 4% stock exit cost | −$8,372 | −$1,291 | +$59 | $0 |
| Five-day whipsaw ending flat | +$3,689 | +$3,255 | +$4,605 | $0 |
| USDY −10%, stock flat | +$349 | −$184 | +$1,166 | $0 |
| Stock +100%, USDY −10%, 8% stock exit cost | −$11,247 | −$3,558 | −$2,208 | $0 |
| Stock +30%, both venues unavailable | −$3,014 | −$75 | +$1,277 | $14,267 |

The inventory-plus-reserve treatment ended with both nonnegative aggregate coverage and less than one cent of outstanding wallet value in 14 of 20 path/order combinations. The remaining cases were the −45% gap, the combined +100% gap and depeg, and the venue outage, each in both orders. During the outage, the reserved run paid $832.54 with $517.46 left in the vault. The remaining requested lots exceeded the available cash or hit program gates. Smaller partial withdrawals could change the sequence. There is no calibrated event probability behind these counts.

## What the runs measure

- One wallet buys $3,000 long, $9,000 senior, $1,000 short and $500 Leveraged Earn through the program. Other economic claims come from the initialized long and short seed balances. A 90% request refers to all issued senior shares. A junior-first run tries long, short and Leveraged Earn before senior. Each fork is disposable and independently funded.
- The current program keeps the deposits in USDC. Its desk starts with funded stock and USDY matching the seed pool, alongside the program's ordinary numerical desk-capacity settings. The $500,000 numerical desk reserve contributes zero dollars to physical asset coverage. In the local grid the current path attempts withdrawals using the vault alone. The fork comparison also sells its seed inventory and retries.
- The counterfactual grants the desk a fork-only SPL allowance, capped at subscriptions, when creating the empty vault. A signed exchange pays the funded maker and transfers both assets. The reserve treatment adds exactly $1,350 of external first-loss cash once. Those economics require a production custody and execution implementation. The simulator only measures them.
- The local grid uses funded two-sided SPL transfers at the prescribed exit bids, normally 1% below stock mark and 0.1% below USDY mark. Each step advances one day, publishes prices, runs applicable program rebalances and accrues carry. The physical desk holds the entry inventory until liquidation. In particular, the whipsaw result includes the difference between static desk holdings and the program's repeated book rebalances. Its surplus cannot be attributed to a replicating trading strategy.
- Every run reconciles lent stock against short debt, each tranche's modeled supply against genesis balances and actual SPL supply, and each wallet payment against vault debits. Rejected withdrawals preserve balances, shares and market state. Valuations use the program's haircut-aware per-share NAVs. A successful exit with a residual seed deficit counts as impaired. Cash and proceeds are reconciled in integer units. SOL transaction fees and rent are funded separately.
- These runs cover one market, one subscription mix and specific order sizes. The positive $59 margin in the +80% scenario leaves little room for execution error. The combined shock required $3,558 beyond the matched-inventory treatment in this grid. That is an observed scenario deficit, not a reserve recommendation. The venue outage also requires a rule for partial or queued redemptions, since additional stock collateral alone cannot settle a USDC withdrawal.

## Reproduce

From the repository root, run the following commands. Each rebuilds the program. The first uses local fixtures. The second uses the configured mainnet RPC and Jupiter quotation service for three fresh isolated forks. Quotes and outputs vary with market conditions.

```sh
pnpm sim:settlement --output=/tmp/settlement-grid.json
pnpm sim:settlement --live-fork --output=/tmp/settlement-fork.json
```

The [full grid](./settlement-grid.json) records opening, stressed, pre-liquidation and final balances, tranche NAVs, payouts, rejections and fills. Both result files include the program binary hash.
