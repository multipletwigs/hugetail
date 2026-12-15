use anchor_lang::prelude::*;

use crate::{error::ErrorCode, math::update_ewma_var, state::Market};

#[derive(Accounts)]
pub struct PublishPrice {
    pub keeper: Signer,
    #[account(mut)]
    pub market: Account<Market>,
}

/// Keeper publishes live CoinGecko Pro RWA spot, live USDY share price,
/// live CoinGecko on-chain DEX price & estimated $50k impact (bps), plus `dex_quote_live` and `usdy_swap_slip_bps`.
/// If `dex_quote_live == false` (e.g. no live CoinGecko DEX price), Stage-1 internal settle is disabled.
pub fn handle_publish_price(
    ctx: &mut Context<PublishPrice>,
    price_e6: u64,
    usdy_price_e6: u64,
    dex_price_e6: u64,
    dex_impact_bps: u64,
    dex_quote_live: bool,
    usdy_swap_slip_bps: u8,
    timestamp: i64,
) -> Result<()> {
    let market = &mut ctx.accounts.market;
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require!(
        *ctx.accounts.keeper.address() == market.keeper
            || *ctx.accounts.keeper.address() == market.authority,
        ErrorCode::Unauthorized
    );
    require!(price_e6 > 0, ErrorCode::InvalidPrice);
    require!(usdy_price_e6 > 0, ErrorCode::InvalidPrice);
    if dex_quote_live {
        require!(dex_price_e6 > 0, ErrorCode::InvalidPrice);
    }

    let clock = Clock::get()?;
    let max_staleness_secs = (((market.max_staleness_slots as i64) * 2) / 5).max(1);
    // `timestamp` is the upstream source observation timestamp (Unix seconds).
    // Repeatedly publishing the same cached price (`timestamp <= market.oracle_updated_ts`) or
    // publishing an already-stale observation MUST fail and must NEVER refresh `oracle_updated_slot`.
    require!(timestamp > 0, ErrorCode::StaleOracle);
    require!(timestamp > market.oracle_updated_ts, ErrorCode::StaleOracle);
    if clock.unix_timestamp > 0 {
        let obs_age_secs = clock.unix_timestamp.saturating_sub(timestamp);
        require!(obs_age_secs <= max_staleness_secs, ErrorCode::StaleOracle);
        require!(timestamp <= clock.unix_timestamp + 30, ErrorCode::StaleOracle);
    }

    let elapsed = timestamp.saturating_sub(market.oracle_updated_ts);
    market.ewma_var_e12 = update_ewma_var(
        market.ewma_var_e12,
        market.oracle_price_e6,
        price_e6,
        elapsed,
    );
    market.oracle_price_e6 = price_e6;
    market.usdy_price_e6 = usdy_price_e6;
    market.dex_price_e6 = if dex_quote_live { dex_price_e6 } else { 0 };
    market.dex_impact_bps = dex_impact_bps;
    market.dex_quote_live = if dex_quote_live { 1 } else { 0 };
    market.usdy_swap_slip_bps = usdy_swap_slip_bps;
    market.oracle_updated_ts = timestamp;
    market.oracle_updated_slot = clock.slot;
    market.price_update_count = market
        .price_update_count
        .checked_add(1)
        .ok_or(ErrorCode::MathOverflow)?;

    msg!("Published live RWA, USDY, DEX price & DEX impact");
    Ok(())
}

/// Authority or keeper dynamically updates pool TVL / short debt / single-deposit caps
/// derived from the live DEX depth estimate (`Q_max(1%)` with 0.5x CLMM crash haircut).
pub fn handle_update_caps(
    ctx: &mut Context<PublishPrice>,
    max_long_tvl_usd: u64,
    max_short_debt_usd: u64,
    max_single_deposit_usd: u64,
) -> Result<()> {
    let market = &mut ctx.accounts.market;
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require!(
        *ctx.accounts.keeper.address() == market.keeper
            || *ctx.accounts.keeper.address() == market.authority,
        ErrorCode::Unauthorized
    );
    require!(
        max_long_tvl_usd > 0
            && max_short_debt_usd > 0
            && max_single_deposit_usd > 0
            && max_short_debt_usd <= max_long_tvl_usd
            && max_single_deposit_usd <= max_long_tvl_usd,
        ErrorCode::InvalidRiskParams
    );

    market.max_long_tvl_usd = max_long_tvl_usd;
    market.max_short_debt_usd = max_short_debt_usd;
    market.max_single_deposit_usd = max_single_deposit_usd;

    msg!("Updated dynamic liquidity-derived pool caps");
    Ok(())
}
