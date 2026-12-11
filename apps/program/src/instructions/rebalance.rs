use anchor_lang::prelude::*;

use crate::{
    error::ErrorCode,
    instructions::tranche_ops::require_fresh_oracle,
    math::{
        compute_long_rebalance, compute_short_rebalance, compute_yield_accruals,
        LongRebalanceAction, ShortRebalanceAction,
    },
    state::Market,
};

#[derive(Accounts)]
pub struct RebalanceMarket {
    pub keeper: Signer,
    #[account(mut)]
    pub market: Account<Market>,
}

pub fn rebalance_long(ctx: &mut Context<RebalanceMarket>) -> Result<()> {
    let market = &mut ctx.accounts.market;
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;

    match compute_long_rebalance(market)? {
        LongRebalanceAction::None => return Err(ErrorCode::RebalanceNotNeeded.into()),
        LongRebalanceAction::SellRwaForUsdc {
            rwa_amount,
            usdc_amount,
        } => {
            market.long_rwa_spot -= rwa_amount;
            market.long_usdc_buffer = market
                .long_usdc_buffer
                .checked_add(usdc_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            market.desk_rwa_reserve = market
                .desk_rwa_reserve
                .checked_add(rwa_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            market.desk_usdc_reserve -= usdc_amount;
            msg!("Long pool sold RWA for USDC buffer");
        }
        LongRebalanceAction::BuyRwaWithUsdc {
            usdc_amount,
            rwa_amount,
        } => {
            market.long_usdc_buffer -= usdc_amount;
            market.long_rwa_spot = market
                .long_rwa_spot
                .checked_add(rwa_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            market.desk_rwa_reserve -= rwa_amount;
            market.desk_usdc_reserve = market
                .desk_usdc_reserve
                .checked_add(usdc_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            msg!("Long pool bought RWA with USDC buffer");
        }
    }

    market.rebalance_count = market
        .rebalance_count
        .checked_add(1)
        .ok_or(ErrorCode::MathOverflow)?;
    Ok(())
}

pub fn rebalance_short(ctx: &mut Context<RebalanceMarket>, prefer_internal: bool) -> Result<()> {
    let market = &mut ctx.accounts.market;
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;

    match compute_short_rebalance(market, prefer_internal)? {
        ShortRebalanceAction::None => return Err(ErrorCode::RebalanceNotNeeded.into()),
        ShortRebalanceAction::BuyRwaToCover {
            usdy_shares_spent,
            usdc_value,
            rwa_amount,
        } => {
            market.short_usdy_shares -= usdy_shares_spent;
            market.short_rwa_debt -= rwa_amount;
            market.desk_rwa_reserve -= rwa_amount;
            market.desk_usdc_reserve = market
                .desk_usdc_reserve
                .checked_add(usdc_value)
                .ok_or(ErrorCode::MathOverflow)?;
            market.long_rwa_lent = market.long_rwa_lent.saturating_sub(rwa_amount);
            market.long_rwa_spot = market
                .long_rwa_spot
                .checked_add(rwa_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            msg!("Short pool Stage-1 DEX cover repaid RWA debt");
        }
        ShortRebalanceAction::InternalUsdcSettle {
            rwa_debt_repaid,
            usdy_shares_spent,
            usdc_to_long_buffer,
            fee_to_long_pool,
        } => {
            market.short_usdy_shares -= usdy_shares_spent;
            market.short_rwa_debt -= rwa_debt_repaid;
            market.long_rwa_lent = market.long_rwa_lent.saturating_sub(rwa_debt_repaid);
            market.long_usdc_buffer = market
                .long_usdc_buffer
                .checked_add(usdc_to_long_buffer)
                .ok_or(ErrorCode::MathOverflow)?;
            market.accrued_carry_usdc = market
                .accrued_carry_usdc
                .checked_add(fee_to_long_pool)
                .ok_or(ErrorCode::MathOverflow)?;
            market.internal_settle_count = market
                .internal_settle_count
                .checked_add(1)
                .ok_or(ErrorCode::MathOverflow)?;
            msg!("Short pool Internal Settlement compensated Long Pool at max(oracle,dex) + live impact fee");
        }
        ShortRebalanceAction::BorrowAndSellToRelever {
            rwa_amount,
            usdc_value,
            usdy_shares_minted,
        } => {
            market.long_rwa_spot -= rwa_amount;
            market.long_rwa_lent = market
                .long_rwa_lent
                .checked_add(rwa_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            market.desk_rwa_reserve = market
                .desk_rwa_reserve
                .checked_add(rwa_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            market.desk_usdc_reserve -= usdc_value;
            market.short_rwa_debt = market
                .short_rwa_debt
                .checked_add(rwa_amount)
                .ok_or(ErrorCode::MathOverflow)?;
            market.short_usdy_shares = market
                .short_usdy_shares
                .checked_add(usdy_shares_minted)
                .ok_or(ErrorCode::MathOverflow)?;
            msg!("Short pool borrowed and sold RWA to re-lever into USDY shares");
        }
    }

    market.rebalance_count = market
        .rebalance_count
        .checked_add(1)
        .ok_or(ErrorCode::MathOverflow)?;
    Ok(())
}

/// Real yield accrual using on-chain Solana `Clock` (NEVER trusts caller-supplied timestamps!)
/// and capping elapsed time at `MAX_ACCRUAL_ELAPSED_SECS` (7 days) per call:
/// - Proportional T-bill waterfall (`50%` Senior `htUSD` / `35%` Mezzanine `mUSDC` / `15%` Short Junior)
///   computed from actual realized `usdy_price_e6` appreciation (zero rate-regime cliff!).
/// - Long Junior pays `6%` APR leverage fee to Senior `htUSD` (bounded per call).
pub fn accrue_carry(ctx: &mut Context<RebalanceMarket>) -> Result<()> {
    let market = &mut ctx.accounts.market;
    require!(market.paused == 0, ErrorCode::MarketPaused);

    let now_ts = Clock::get()?.unix_timestamp;
    let acc = compute_yield_accruals(market, now_ts)?;
    if acc.long_buffer_gain_usd > 0 {
        market.long_usdc_buffer = market
            .long_usdc_buffer
            .checked_add(acc.long_buffer_gain_usd)
            .ok_or(ErrorCode::MathOverflow)?;
    }
    if acc.short_carry_shares > 0 && acc.short_carry_usd > 0 {
        market.short_usdy_shares -= acc.short_carry_shares;
        market.long_usdc_buffer = market
            .long_usdc_buffer
            .checked_add(acc.short_carry_usd)
            .ok_or(ErrorCode::MathOverflow)?;
        market.accrued_carry_usdc = market
            .accrued_carry_usdc
            .checked_add(acc.short_carry_usd)
            .ok_or(ErrorCode::MathOverflow)?;
    }

    // The senior index has 6 decimals, so a leverage fee accrued over too short a window rounds
    // to no change. Keep the clock where it was in that case so the fee keeps building until it
    // is large enough to move the index, instead of being dropped.
    let fee_rounded_away = acc.long_leverage_fee_usd > 0
        && acc.short_carry_usd == 0
        && acc.new_senior_index_e6 == market.senior_index_e6;

    market.senior_index_e6 = acc.new_senior_index_e6;
    market.mezz_index_e6 = acc.new_mezz_index_e6;

    if market.usdy_price_e6 > market.last_accrued_usdy_price_e6 {
        market.last_accrued_usdy_price_e6 = market.usdy_price_e6;
    }
    if now_ts > market.last_carry_ts && !fee_rounded_away {
        market.last_carry_ts = now_ts;
    }

    msg!("Accrued clock-bounded proportional Senior htUSD & Mezzanine mUSDC yield indices");
    Ok(())
}
