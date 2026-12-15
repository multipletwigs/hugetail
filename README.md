# Hugetail

[Live site](https://hugetail.com) · [Trading terminal](https://hugetail.com/app#keeper) · [Run locally](#run-locally) · [Deployment](docs/deployment.md)

Hugetail lets you go long or short on tokenized stocks on Solana. Each market pools the positions. A keeper uses Coingecko prices to adjust leverage for the whole pool, so holders never get individual margin calls.

[![Hugetail’s landing page shows a 3× long through a price drop and recovery](docs/screenshots/landing.png)](https://hugetail.com/#how)

**Why does the chart end at $82 when the stock is back at $100?** In this example the pool sold shares on the way down, so it held fewer shares during the recovery. You keep your tokens through a rebalance, but they can still lose their entire value.

## The problem

Most people buy a stock and hold it for a long time. Some of them want more exposure to a stock they believe in, so they look at leverage. Then one fear stops them: **a single piece of bad news can wipe out the position overnight**, even if the stock recovers the next week.

Tokenized stocks trade on Solana at all hours, so news can move the price at any time. Normal leverage makes this worse.

- **A short drop can close your position.** With a normal 3× margin long, a fall of about 33% uses all of your deposit. The lender closes the position before that point. If the stock recovers later, you get nothing back.
- **You must watch the price all the time.** To stay open, you must add collateral or reduce the position yourself, also at night and on weekends.
- **A short needs stock to borrow.** Someone must lend the stock token, and the lender needs protection if the price jumps.

## Our solution

Hugetail moves the leverage from each user to a shared pool.

- **Bad news does not trigger a personal liquidation.** You hold a token, not a loan, so you can keep it through a drop. When leverage leaves its band, the keeper rebalances the whole pool. You can still lose your full deposit.
- **Long and Short support each other.** The Short pool borrows its stock from the Long pool.
- **Earn deposits pay for the leverage.** Earn funds Long, and Leveraged Earn adds a cushion behind Short. In return, both receive yield. Both can lose money after the leveraged side is used up.
- **Market data drives the pool.** Coingecko prices, liquidity and volatility tell the keeper when to rebalance and how much leverage Short can use.

## Try the demo

1. Open the [trading terminal](https://hugetail.com/app#keeper) and select **NVDAx**. The shared Surfpool fork can take a minute to start. Choose **Use demo wallet** for 10,000 test USDC and SOL for fees.
2. Select **Short** and buy a small position. Compare the current leverage with its target. Note the number of NVDAx shares borrowed under **Pool risk**.
3. In **Keeper log**, choose **Simulate +20%**. The borrowed shares now cost more to repay. Watch Short’s token value, collateral ratio and debt. If the move triggers a buyback, the borrowed share count falls.
4. Choose **Clear price shock** to resume the feed. The shock affects everyone on the fork and clears automatically after 45 seconds. Clearing it preserves completed trades.

[![The Surfpool terminal shows eight markets, NVDAx pool balances, the keeper log and the demo wallet](docs/screenshots/terminal.png)](https://hugetail.com/app#keeper)

**Test funds only.** This unaudited prototype uses a shared Surfpool fork. Balances reset on restart.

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

**Why can Leveraged Earn show $0 available?** It opens for deposits when Short needs more collateral. At the 175% target, the pool is fully funded. The [Yield tab](https://hugetail.com/app#yield) estimates returns using current deposits and the USDY rate.

### When the keeper trades

[![NVDAx Long and Short gauges show each pool’s collateral ratio, current leverage and target leverage](docs/screenshots/rebalancing.png)](https://hugetail.com/#rebalancing)

**Long** targets 150% collateral, or about 3× exposure. Below 135% the keeper sells stock for USDC. Above 165% it buys stock with available USDC. A higher collateral ratio means lower leverage. With no spare cash, Long can stay above the band and below 3× even while the keeper is running.

**Short** targets $175 of collateral per $100 of stock owed. Volatility sets a separate leverage target between 1.5× and 2.5×. At a 2× target, the keeper normally waits between 1.3× and 2.7×. Above that range it reduces debt. Below it the pool can borrow and sell more shares within its limits. Collateral below 130% or nearly exhausted Short equity triggers an emergency attempt to reduce debt.

## Why these rebalance bands?

### Original backtest · AAPL and NVDA, 2022–2026

How much does the pool spend chasing small price moves? The [original backtest notes](docs/pools.md#original-calibration) report two reasons we widened the bands.

- **Long.** On AAPL, moving from 145.5–155.6% to **135–165%** collateral cut rebalances from **183 to 33**. Modeled slippage fell from $2,972 to $2,157.
- **Short.** Widening the trading range from 72–125% to **65–135% of target leverage** cut modeled slippage from **$888 to $449**.

The repo preserves the original results but lacks the raw five-year price series. The shorter experiment below can be rerun independently.

### Daily replay · AAPLx and NVDAx, January–November 2026

We replayed 335 daily [Coingecko](https://www.coingecko.com/en/api) prices per token to see how much leverage drift came with fewer trades.

| Experiment | Tighter band → current band | AAPLx trades | NVDAx trades | Peak NVDAx leverage |
| --- | --- | ---: | ---: | ---: |
| Long collateral | 145.5–155.6% → **135–165%** | 10 → 0 | 25 → 8 | 3.19× → 3.84× |
| Short leverage at a 2× target | 1.44–2.50× → **1.30–2.70×** | 6 → 3 | 14 → 6 | 2.48× → 2.68× |

On NVDAx, the wider Long band saved 17 trades but let exposure climb to 3.84×. We measured leverage after each daily check and held Short’s target at 2×. The experiment excludes fees, slippage and yield, so it can’t tell us which setting would have earned more.

Run `node scripts/replay-bands.mjs` to [repeat the experiments](docs/pools.md#replay-the-rebalance-bands).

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

On [Surfpool](https://hugetail.com/app#keeper), a test maker can repay short debt in a single transaction. The transfers and debt update succeed or roll back together. The demo models trading costs and some inventory changes.

## Run locally

Install Node 24+, the pnpm version in [package.json](package.json) and the [Solana toolchain](docs/deployment.md#local-development). Run these commands from the repo root.

```sh
test -f .env || cp .env.example .env
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL Vite prints and visit `/app`. The app starts eight markets on a local Surfpool fork. If public endpoints hit rate limits, add `COINGECKO_API_KEY` and `MAINNET_RPC_URL` to `.env` using [.env.example](.env.example).

For paper trading without a Solana toolchain, use `pnpm dev:paper` in place of `pnpm dev`.

## Further reading

- [Pool mechanics and simulations](docs/pools.md) · Deposit limits, yield and stress tests
- [Development and deployment](docs/deployment.md) · Local tools, Railway and Solana devnet
