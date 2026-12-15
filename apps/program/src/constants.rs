use anchor_lang::prelude::*;

/// PDA seed of the program-wide config that names the admin allowed to create markets.
pub const CONFIG_SEED: &[u8] = b"config";
/// The upgradeable BPF loader, owner of the program's ProgramData account (which records the
/// upgrade authority that may initialise the config).
pub const BPF_LOADER_UPGRADEABLE: Address = anchor_lang::address!("BPFLoaderUpgradeab1e11111111111111111111111");

/// PDA seed of a market, followed by its RWA mint: one market per RWA mint.
pub const MARKET_SEED: &[u8] = b"market";
/// PDA seeds (each followed by the market address) for the USDC vault and the tranche share mints.
pub const VAULT_SEED: &[u8] = b"vault";
pub const LONG_MINT_SEED: &[u8] = b"long";
pub const SHORT_MINT_SEED: &[u8] = b"short";
pub const SENIOR_MINT_SEED: &[u8] = b"senior";
pub const MEZZ_MINT_SEED: &[u8] = b"mezz";
/// PDA seeds for physical inventory custody and atomic flash-cover vaults.
pub const COVER_VAULTS_SEED: &[u8] = b"cover_vaults";
pub const RWA_VAULT_SEED: &[u8] = b"rwa_vault";
pub const USDY_VAULT_SEED: &[u8] = b"usdy_vault";
/// Atomic flash-cover route selectors.
pub const ROUTE_DEX_COVER: u8 = 0;
pub const ROUTE_INTERNAL_SETTLE: u8 = 1;
/// Solana Instructions Sysvar address for atomic begin/finalize transaction introspection.
pub const SYSVAR_INSTRUCTIONS_ID: Address =
    anchor_lang::address!("Sysvar1nstructions1111111111111111111111111");
/// Tranche shares and USDC all use 6 decimals, matching `PRICE_SCALE`.
pub const SHARE_DECIMALS: u8 = 6;

/// Fixed-point scale for USD prices and 6-decimal token amounts (RWA, USDC, USDY, htUSD, xhtUSD, long & short junior shares).
pub const PRICE_SCALE: u64 = 1_000_000;

/// Scale for on-chain EWMA daily variance (1e12 = 1.0 daily variance).
pub const VAR_SCALE: u128 = 1_000_000_000_000;

/// Basis points denominator (10_000 = 100%).
pub const BPS_SCALE: u64 = 10_000;

/// Default Long Pool collateral ratio bands (target 150% -> ~3x Long Junior).
pub const DEFAULT_TARGET_CR_BPS: u64 = 15_000;
pub const DEFAULT_LOWER_CR_BPS: u64 = 13_500;
pub const DEFAULT_UPPER_CR_BPS: u64 = 16_500;

/// Default Short Mirror Pool bands:
/// 175% Pool CR = 25% Leveraged Earn (`xhtUSD`) + 50% Short Junior -> 2.0x Short Junior leverage,
/// surviving up to +50% moves before Junior wipeout and +75% before Senior impairment.
pub const DEFAULT_SHORT_TARGET_CR_BPS: u64 = 17_500;
pub const DEFAULT_SHORT_LOWER_CR_BPS: u64 = 15_000;
pub const DEFAULT_SHORT_UPPER_CR_BPS: u64 = 20_500;
pub const DEFAULT_CIRCUIT_BREAKER_CR_BPS: u64 = 13_000; // Stage-2 Hard Circuit Breaker

/// Conservative EWMA Vol-Adaptive Short Leverage bounds for single-stock RWAs: 1.50x to 2.50x.
pub const MIN_ADAPTIVE_SHORT_LEV_BPS: u64 = 15_000;
pub const MAX_ADAPTIVE_SHORT_LEV_BPS: u64 = 25_000;
/// Stage-1 Short leverage hysteresis band around target `l*`: 0.65x to 1.35x (1.30x..2.70x at l*=2.0x).
/// 5-year real AAPL/NVDA sweep: cuts 5y slippage in half vs 0.72-1.25x, trims trades to 15/5y,
/// improves chop returns by +9.4%, lifts Leveraged Earn yield, and keeps $0 bad debt on +839% NVDA.
pub const SHORT_LOWER_LEV_MULT_PCT: u128 = 65;
pub const SHORT_UPPER_LEV_MULT_PCT: u128 = 135;
/// Volatility scaling numerator: 0.52 * 10_000 * 10_000 = 52_000_000 (26% annualized vol -> 2.00x).
pub const VOL_TARGET_NUMERATOR: u128 = 52_000_000;

/// Max fraction of Long Pool RWA that can be lent internally to the Short Mirror Pool (50%).
pub const DEFAULT_SHORT_BORROW_CAP_BPS: u64 = 5_000;

/// Leverage fee paid by Long Juniors to Senior `htUSD` holders (6.00% APR on senior liability).
pub const DEFAULT_LONG_LEVERAGE_FEE_BPS: u64 = 600;

/// Stock-borrow Senior share of realized USDY T-bill appreciation (50% = 5,000 bps).
/// Proportional waterfall eliminates the fixed-rate break-even cliff when T-bill yields fall!
pub const DEFAULT_CARRY_RATE_BPS: u64 = 5_000;

/// Priority Leveraged Earn (`xhtUSD`) share of realized USDY T-bill appreciation (35% = 3,500 bps).
/// At 175% Short CR & 4.5% T-bill yield -> ~11% APR to Leveraged Earn, ~3.9% on debt to Seniors, +2.4% net carry to Short Juniors;
/// at 2.0% T-bill yield -> ~4.9% APR to Leveraged Earn, ~1.75% to Seniors, +1.05% net carry to Short Juniors (never negative!).
pub const DEFAULT_MEZZ_YIELD_BPS: u64 = 3_500;

/// Floor fee paid directly to Long Pool on Internal USDC Settlement (75 bps; scales up to the live DEX impact estimate).
pub const DEFAULT_INTERNAL_SETTLE_FEE_BPS: u64 = 75;

/// Live DEX impact threshold above which keeper routes Stage-1 covers to Internal Settlement instead of DEX (200 bps).
/// Keeps routine Stage-1 covers (~50-125 bps on the DEX) on the DEX so Long Pool stays in spot stock!
pub const DEX_STRESS_IMPACT_BPS: u64 = 200;

/// Default USDY <-> USDC swap slippage bps (the keeper keeps this default: CoinGecko has no USDY swap quote).
pub const DEFAULT_USDY_SWAP_SLIP_BPS: u8 = 10;

/// Max allowed oracle vs live DEX price deviation for discretionary Stage-1 Internal Settlement (100 bps).
/// Note: Stage-2 Emergency Circuit Breaker NEVER deadlocks on divergence — it falls back to conservative settlement.
pub const DEFAULT_MAX_ORACLE_DEV_BPS: u64 = 100;

/// Max elapsed seconds credited in a single `accrue_carry` call (7 days) to prevent lump-sum accrual spikes.
pub const MAX_ACCRUAL_ELAPSED_SECS: u128 = 7 * 86_400;

/// Default liquidity-matched caps (dynamically updated on-chain via `update_caps` from the live Q_max(1%) depth estimate):
/// Formula with 0.5x CLMM crash haircut:
///   safe_trade = 0.50 * Q_max(1%)
///   max_long_tvl = safe_trade / 0.30   (~1.67 * Q_max(1%))
///   max_short_debt = min(safe_trade, 0.50 * max_long_tvl)
///   max_single_deposit = 0.10 * max_long_tvl
pub const MAX_SINGLE_DEPOSIT_USD: u64 = 10_000 * PRICE_SCALE;
pub const MAX_LONG_POOL_TVL_USD: u64 = 100_000 * PRICE_SCALE;
pub const MAX_SHORT_DEBT_USD: u64 = 35_000 * PRICE_SCALE;

/// Max slippage fee applied to Senior redemptions that require spot RWA sale or Short recall (200 bps)
/// so first-mover bank-run redeemers pay their own liquidation slippage instead of socializing it!
pub const MAX_REDEEM_SLIP_FEE_BPS: u64 = 200;

/// Seconds per year and per day.
pub const SECONDS_PER_YEAR: u128 = 31_536_000;
pub const SECONDS_PER_DAY: u128 = 86_400;

/// Default oracle staleness window in Solana slots (~150 slots ≈ 60s at ~400ms/slot).
/// Monotonic `Clock::slot` avoids validator timestamp drift; trades and rebalances revert beyond this limit.
pub const DEFAULT_MAX_STALENESS_SLOTS: u64 = 150;
