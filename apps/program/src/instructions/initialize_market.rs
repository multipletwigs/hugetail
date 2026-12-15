use anchor_lang::prelude::*;
use anchor_spl::token_interface::Mint;

use crate::{
    constants::{
        DEFAULT_CARRY_RATE_BPS, DEFAULT_CIRCUIT_BREAKER_CR_BPS, DEFAULT_INTERNAL_SETTLE_FEE_BPS,
        DEFAULT_LONG_LEVERAGE_FEE_BPS, DEFAULT_LOWER_CR_BPS, DEFAULT_MAX_ORACLE_DEV_BPS,
        DEFAULT_MAX_STALENESS_SLOTS, DEFAULT_MEZZ_YIELD_BPS, DEFAULT_SHORT_BORROW_CAP_BPS,
        DEFAULT_SHORT_LOWER_CR_BPS, DEFAULT_SHORT_TARGET_CR_BPS, DEFAULT_SHORT_UPPER_CR_BPS,
        DEFAULT_TARGET_CR_BPS, DEFAULT_UPPER_CR_BPS, DEFAULT_USDY_SWAP_SLIP_BPS, CONFIG_SEED,
        MARKET_SEED,
        MAX_LONG_POOL_TVL_USD, MAX_SHORT_DEBT_USD, MAX_SINGLE_DEPOSIT_USD, PRICE_SCALE,
    },
    error::ErrorCode,
    math::{rwa_to_usd, usd_to_usdy_shares},
    state::{Config, Market},
};

#[derive(AnchorSerialize, AnchorDeserialize, IdlType, Clone, Debug)]
pub struct InitializeMarketArgs {
    pub keeper: Address,
    pub usdc_mint: Address,
    pub senior_mint: Address,
    pub long_mint: Address,
    pub short_mint: Address,
    pub initial_price_e6: u64,
    pub initial_usdy_price_e6: u64,
    pub initial_dex_price_e6: u64,
    pub initial_dex_impact_bps: u64,
    pub initial_ewma_var_e12: u64,
    pub initial_ts: i64,
    pub initial_long_rwa: u64,
    pub initial_senior_supply: u64,
    pub initial_short_usdc: u64,
    pub initial_short_borrow_rwa: u64,
    pub desk_rwa_reserve: u64,
    pub desk_usdc_reserve: u64,
}

/// Creates the market for one RWA mint. Only the config's admin can, so no one else can claim a
/// mint's market PDA first; the admin becomes the market's authority.
#[derive(Accounts)]
pub struct InitializeMarket {
    #[account(mut)]
    pub admin: Signer,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<Config>,
    /// The underlying RWA: an SPL Token or Token-2022 mint, and the market's PDA seed.
    pub rwa_mint: InterfaceAccount<Mint>,
    #[account(
        init,
        payer = admin,
        seeds = [MARKET_SEED, rwa_mint.address().as_ref()],
        bump
    )]
    pub market: Account<Market>,
    pub system_program: Program<System>,
}

pub fn handle_initialize_market(
    ctx: &mut Context<InitializeMarket>,
    args: InitializeMarketArgs,
) -> Result<()> {
    require!(
        ctx.accounts.config.admin == *ctx.accounts.admin.address(),
        ErrorCode::Unauthorized
    );
    require!(args.initial_price_e6 > 0, ErrorCode::InvalidPrice);
    require!(args.initial_usdy_price_e6 > 0, ErrorCode::InvalidPrice);
    require!(args.initial_dex_price_e6 > 0, ErrorCode::InvalidPrice);
    require!(args.initial_ewma_var_e12 > 0, ErrorCode::InvalidRiskParams);
    require!(args.initial_long_rwa > 0, ErrorCode::InvalidAmount);

    let total_rwa_usd = rwa_to_usd(args.initial_long_rwa, args.initial_price_e6)?;
    require!(
        total_rwa_usd > args.initial_senior_supply,
        ErrorCode::InsufficientCollateral
    );
    let initial_long_junior_supply = total_rwa_usd
        .checked_sub(args.initial_senior_supply)
        .ok_or(ErrorCode::MathOverflow)?;

    let max_short_borrow = ((args.initial_long_rwa as u128)
        .checked_mul(DEFAULT_SHORT_BORROW_CAP_BPS as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / 10_000u128) as u64;
    require!(
        args.initial_short_borrow_rwa <= max_short_borrow,
        ErrorCode::ShortBorrowCapExceeded
    );

    let borrow_proceeds_usd = rwa_to_usd(args.initial_short_borrow_rwa, args.initial_price_e6)?;
    let short_vault_total_usd = args
        .initial_short_usdc
        .checked_add(borrow_proceeds_usd)
        .ok_or(ErrorCode::MathOverflow)?;
    let short_usdy_shares = usd_to_usdy_shares(short_vault_total_usd, args.initial_usdy_price_e6)?;
    let long_rwa_spot = args
        .initial_long_rwa
        .checked_sub(args.initial_short_borrow_rwa)
        .ok_or(ErrorCode::MathOverflow)?;

    // Split initial 75% short cushion 1/3 Leveraged Earn (25% of debt) + 2/3 Short Junior (50% of debt) -> 2.0x Short!
    let short_mezz_supply = args.initial_short_usdc / 3;
    let short_junior_supply = args
        .initial_short_usdc
        .checked_sub(short_mezz_supply)
        .ok_or(ErrorCode::MathOverflow)?;

    let clock = Clock::get()?;
    let init_ts = if clock.unix_timestamp > 0 {
        clock.unix_timestamp
    } else {
        args.initial_ts
    };

    let market = &mut ctx.accounts.market;
    market.oracle_price_e6 = args.initial_price_e6;
    market.usdy_price_e6 = args.initial_usdy_price_e6;
    market.last_accrued_usdy_price_e6 = args.initial_usdy_price_e6;
    market.dex_price_e6 = args.initial_dex_price_e6;
    market.dex_impact_bps = args.initial_dex_impact_bps;
    market.oracle_updated_ts = init_ts;
    market.oracle_updated_slot = clock.slot;
    market.max_staleness_slots = DEFAULT_MAX_STALENESS_SLOTS;
    market.price_update_count = 1;
    market.ewma_var_e12 = args.initial_ewma_var_e12;

    market.target_cr_bps = DEFAULT_TARGET_CR_BPS;
    market.lower_cr_bps = DEFAULT_LOWER_CR_BPS;
    market.upper_cr_bps = DEFAULT_UPPER_CR_BPS;
    market.short_target_cr_bps = DEFAULT_SHORT_TARGET_CR_BPS;
    market.short_lower_cr_bps = DEFAULT_SHORT_LOWER_CR_BPS;
    market.short_upper_cr_bps = DEFAULT_SHORT_UPPER_CR_BPS;
    market.short_borrow_cap_bps = DEFAULT_SHORT_BORROW_CAP_BPS;
    market.long_leverage_fee_bps = DEFAULT_LONG_LEVERAGE_FEE_BPS;
    market.carry_rate_bps = DEFAULT_CARRY_RATE_BPS;
    market.mezz_yield_bps = DEFAULT_MEZZ_YIELD_BPS;
    market.internal_settle_fee_bps = DEFAULT_INTERNAL_SETTLE_FEE_BPS;
    market.max_oracle_dev_bps = DEFAULT_MAX_ORACLE_DEV_BPS;
    market.circuit_breaker_cr_bps = DEFAULT_CIRCUIT_BREAKER_CR_BPS;
    market.max_long_tvl_usd = MAX_LONG_POOL_TVL_USD;
    market.max_short_debt_usd = MAX_SHORT_DEBT_USD;
    market.max_single_deposit_usd = MAX_SINGLE_DEPOSIT_USD;

    market.long_rwa_spot = long_rwa_spot;
    market.long_rwa_lent = args.initial_short_borrow_rwa;
    market.long_usdc_buffer = 0;
    market.senior_supply = args.initial_senior_supply;
    market.senior_index_e6 = PRICE_SCALE;
    market.long_junior_supply = initial_long_junior_supply;

    market.short_usdy_shares = short_usdy_shares;
    market.short_rwa_debt = args.initial_short_borrow_rwa;
    market.short_mezz_supply = short_mezz_supply;
    market.mezz_index_e6 = PRICE_SCALE;
    market.short_junior_supply = short_junior_supply;

    market.desk_rwa_reserve = args.desk_rwa_reserve;
    market.desk_usdc_reserve = args.desk_usdc_reserve;

    market.rebalance_count = 0;
    market.internal_settle_count = 0;
    market.recall_count = 0;
    market.accrued_carry_usdc = 0;
    market.last_carry_ts = init_ts;

    market.authority = *ctx.accounts.admin.address();
    market.keeper = args.keeper;
    market.rwa_mint = *ctx.accounts.rwa_mint.address();
    market.usdc_mint = args.usdc_mint;
    market.senior_mint = args.senior_mint;
    market.long_mint = args.long_mint;
    market.short_mint = args.short_mint;
    market.mezz_mint = Address::default();

    market.bump = ctx.bumps.market;
    market.paused = 0;
    market.dex_quote_live = 1;
    market.usdy_swap_slip_bps = DEFAULT_USDY_SWAP_SLIP_BPS;
    market.rwa_decimals = ctx.accounts.rwa_mint.decimals();
    market._reserved = [0; 3];

    msg!("Market initialized");
    Ok(())
}
