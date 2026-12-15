use anchor_lang::prelude::*;

/// Program-wide settings: the admin who may create markets. Created once by the program's
/// upgrade authority, so nobody else can claim it (or a market's PDA) first.
#[account]
pub struct Config {
    pub admin: Address,
    pub bump: u8,
    pub _reserved: [u8; 7],
}

/// Core Hugetail RWA Long + Short Mirror Pool market state.
/// Ordered for zero implicit padding (`bytemuck::Pod` / `repr(C)`):
/// 44 x 8-byte scalars (352B) + 8 x 32-byte addresses (256B) + 8 x 1-byte flags (8B) = 616B (+8B disc = 624B).
#[account]
pub struct Market {
    // Live market oracle state (CoinGecko Pro RWA spot, live USDY price, live CoinGecko DEX price & impact, EWMA variance)
    pub oracle_price_e6: u64,
    pub usdy_price_e6: u64,
    pub last_accrued_usdy_price_e6: u64,
    pub dex_price_e6: u64,
    pub dex_impact_bps: u64,
    pub oracle_updated_ts: i64,
    pub oracle_updated_slot: u64,
    pub max_staleness_slots: u64,
    pub price_update_count: u64,
    pub ewma_var_e12: u64,

    // Risk & yield parameters (basis points, 10_000 = 100%)
    pub target_cr_bps: u64,
    pub lower_cr_bps: u64,
    pub upper_cr_bps: u64,
    pub short_target_cr_bps: u64,
    pub short_lower_cr_bps: u64,
    pub short_upper_cr_bps: u64,
    pub short_borrow_cap_bps: u64,
    pub long_leverage_fee_bps: u64,
    pub carry_rate_bps: u64,
    pub mezz_yield_bps: u64,
    pub internal_settle_fee_bps: u64,
    pub max_oracle_dev_bps: u64,
    pub circuit_breaker_cr_bps: u64,

    // Dynamic liquidity-derived caps (updated from the live Q_max(1%) depth estimate with 0.5x CLMM crash haircut!)
    pub max_long_tvl_usd: u64,
    pub max_short_debt_usd: u64,
    pub max_single_deposit_usd: u64,

    // Long Pool accounting (6-decimal fixed point; `senior_index_e6` appreciates as Seniors earn yield!)
    pub long_rwa_spot: u64,
    pub long_rwa_lent: u64,
    pub long_usdc_buffer: u64,
    pub senior_supply: u64,
    pub senior_index_e6: u64,
    pub long_junior_supply: u64,

    // Short Mirror Pool accounting (`short_usdy_shares` valued at live `usdy_price_e6`; `mezz_index_e6` pays 10% APR!)
    pub short_usdy_shares: u64,
    pub short_rwa_debt: u64,
    pub short_mezz_supply: u64,
    pub mezz_index_e6: u64,
    pub short_junior_supply: u64,

    // Liquidity Desk reserves for demo swaps
    pub desk_rwa_reserve: u64,
    pub desk_usdc_reserve: u64,

    // Telemetry
    pub rebalance_count: u64,
    pub internal_settle_count: u64,
    pub recall_count: u64,
    pub accrued_carry_usdc: u64,
    pub last_carry_ts: i64,

    // Authorities & mints (32 bytes each)
    pub authority: Address,
    pub keeper: Address,
    pub rwa_mint: Address,
    pub usdc_mint: Address,
    pub senior_mint: Address,
    pub long_mint: Address,
    pub short_mint: Address,
    /// Leveraged Earn share mint; the default address until `enable_trading` has run.
    pub mezz_mint: Address,

    // Flags & bump (8 bytes total)
    pub bump: u8,
    pub paused: u8,
    pub dex_quote_live: u8,
    pub usdy_swap_slip_bps: u8,
    /// Decimals of the RWA mint, read from the mint when the market is created.
    pub rwa_decimals: u8,
    pub _reserved: [u8; 3],
}

/// Companion PDA (`[b"cover_vaults", market]`) that holds the market's physical inventory vault
/// addresses (`rwa_vault`, `usdy_vault`) and transient snapshot state during an atomic
/// `begin_short_cover -> [DEX swap] -> finalize_short_cover` transaction.
/// Keeping this separate preserves the exact 624B `Market` layout.
#[account]
pub struct CoverVaults {
    pub market: Address,
    pub usdy_mint: Address,
    pub rwa_vault: Address,
    pub usdy_vault: Address,
    pub keeper: Address,

    pub proposed_rwa: u64,
    pub max_allowed_rwa: u64,
    pub max_usdy_spend: u64,
    pub min_out: u64,
    pub pre_rwa_raw: u64,
    pub pre_usdy_raw: u64,
    pub pre_usdc_raw: u64,
    pub settle_px_e6: u64,
    pub fee_bps: u64,

    /// 0 = idle, 1 = DEX cover in flight, 2 = internal USDC settle in flight.
    pub in_flight: u8,
    pub bump: u8,
    pub rwa_decimals: u8,
    pub _reserved: [u8; 5],
}
