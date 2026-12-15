use anchor_lang::prelude::*;

use crate::{
    constants::{BPS_SCALE, MAX_REDEEM_SLIP_FEE_BPS, PRICE_SCALE},
    error::ErrorCode,
    math::{
        long_effective_cr_bps, long_junior_nav_e6, long_tvl_usd, mezz_deposit_capacity_usd, mezz_nav_e6,
        remaining_short_borrow_capacity, rwa_to_usd, senior_nav_e6, short_cr_bps,
        short_junior_equity_usd, short_junior_nav_e6, short_vault_usd, target_short_leverage_bps,
        usd_to_rwa, usdy_shares_for_usdc_in, usdy_shares_for_usdc_out,
    },
    state::Market,
};

/// Bookkeeping-only tranche actions that move no tokens. Reserved for the market's keeper or
/// authority (desk operations and tests); users trade through `buy` / `sell`, which settle in USDC.
#[derive(Accounts)]
pub struct MarketUserAction {
    pub user: Signer,
    #[account(mut)]
    pub market: Account<Market>,
}

macro_rules! desk_action {
    ($name:ident, $apply:ident) => {
        pub fn $name(ctx: &mut Context<MarketUserAction>, amount: u64) -> Result<()> {
            let user = *ctx.accounts.user.address();
            let market = &mut ctx.accounts.market;
            require!(
                user == market.keeper || user == market.authority,
                ErrorCode::Unauthorized
            );
            $apply(market, amount)?;
            Ok(())
        }
    };
}

desk_action!(mint_senior, apply_mint_senior);
desk_action!(redeem_senior, apply_redeem_senior);
desk_action!(mint_long, apply_mint_long);
desk_action!(redeem_long, apply_redeem_long);
desk_action!(open_short, apply_open_short);
desk_action!(close_short, apply_close_short);
desk_action!(deposit_mezz, apply_deposit_mezz);
desk_action!(withdraw_mezz, apply_withdraw_mezz);

/// Every trade and rebalance prices against `oracle_price_e6`, so it is rejected once either:
/// - the publish slot is more than `max_staleness_slots` Solana slots old (~150 slots ≈ 60s), OR
/// - the underlying source observation timestamp (`oracle_updated_ts`) is older than the
///   corresponding freshness window (~60s) relative to chain time.
pub(crate) fn require_fresh_oracle(market: &Market) -> Result<()> {
    let clock = Clock::get()?;
    let age_slots = clock.slot.saturating_sub(market.oracle_updated_slot);
    require!(age_slots <= market.max_staleness_slots, ErrorCode::StaleOracle);
    if clock.unix_timestamp > 0 && market.oracle_updated_ts > 0 {
        let max_staleness_secs = (((market.max_staleness_slots as i64) * 2) / 5).max(1);
        let obs_age_secs = clock.unix_timestamp.saturating_sub(market.oracle_updated_ts);
        require!(obs_age_secs <= max_staleness_secs, ErrorCode::StaleOracle);
    }
    Ok(())
}

/// Deposit RWA (`rwa_amount`) to mint yield-bearing Senior (`htUSD`) at live `senior_index_e6`.
pub fn apply_mint_senior(market: &mut Market, rwa_amount: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(rwa_amount > 0, ErrorCode::InvalidAmount);

    let deposit_usd = rwa_to_usd(rwa_amount, market.oracle_price_e6)?;
    require!(
        deposit_usd <= market.max_single_deposit_usd,
        ErrorCode::DepositCapExceeded
    );
    require!(
        long_tvl_usd(market)?
            .checked_add(deposit_usd)
            .ok_or(ErrorCode::MathOverflow)?
            <= market.max_long_tvl_usd,
        ErrorCode::PoolCapExceeded
    );
    let senior_shares_out = usd_to_rwa(deposit_usd, market.senior_index_e6)?;
    require!(senior_shares_out > 0, ErrorCode::InvalidAmount);

    market.long_rwa_spot = market
        .long_rwa_spot
        .checked_add(rwa_amount)
        .ok_or(ErrorCode::MathOverflow)?;
    market.senior_supply = market
        .senior_supply
        .checked_add(senior_shares_out)
        .ok_or(ErrorCode::MathOverflow)?;

    Ok(senior_shares_out)
}

/// Burn Senior (`htUSD`) shares to redeem USDC at live `senior_index_e6` ($1.00 + accrued yield!).
/// Waterfall: `long_usdc_buffer` -> `long_rwa_spot` -> **Forced Short Recall** (from Short USDY vault).
pub fn apply_redeem_senior(market: &mut Market, senior_shares: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(senior_shares > 0, ErrorCode::InvalidAmount);
    require!(
        senior_shares <= market.senior_supply,
        ErrorCode::InsufficientLiquidity
    );

    // Pro-rata Senior NAV: `min(senior_index_e6, long_tvl / senior_supply)` prevents first-mover bank-run dilution
    let nav = senior_nav_e6(market)?;
    let mut remaining = rwa_to_usd(senior_shares, nav)?;
    let mut payout_usd = remaining;

    let from_buffer = remaining.min(market.long_usdc_buffer);
    market.long_usdc_buffer -= from_buffer;
    remaining -= from_buffer;

    // Anti-bank-run slippage fee: if redemption exceeds liquid USDC buffer and forces spot RWA sale / Short recall,
    // the exiting Senior pays live liquidation slippage (capped at 200 bps) instead of dumping it onto remaining holders!
    if remaining > 0 {
        let slip_fee_bps = market.dex_impact_bps.min(MAX_REDEEM_SLIP_FEE_BPS) as u128;
        let fee_usd = u64::try_from(
            (remaining as u128)
                .checked_mul(slip_fee_bps)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        remaining = remaining.saturating_sub(fee_usd);
        payout_usd = payout_usd.saturating_sub(fee_usd);
    }

    if remaining > 0 && market.long_rwa_spot > 0 && market.desk_usdc_reserve > 0 {
        let spot_usd = rwa_to_usd(market.long_rwa_spot, market.oracle_price_e6)?;
        let from_spot_usd = remaining.min(spot_usd).min(market.desk_usdc_reserve);
        let rwa_sold = usd_to_rwa(from_spot_usd, market.oracle_price_e6)?.min(market.long_rwa_spot);
        let actual_usd = rwa_to_usd(rwa_sold, market.oracle_price_e6)?.min(market.desk_usdc_reserve);
        market.long_rwa_spot -= rwa_sold;
        market.desk_rwa_reserve = market
            .desk_rwa_reserve
            .checked_add(rwa_sold)
            .ok_or(ErrorCode::MathOverflow)?;
        market.desk_usdc_reserve -= actual_usd;
        remaining = remaining.saturating_sub(actual_usd);
    }

    if remaining > 0 && market.short_rwa_debt > 0 {
        let rwa_to_recall = usd_to_rwa(remaining, market.oracle_price_e6)?
            .min(market.short_rwa_debt)
            .min(market.long_rwa_lent);
        let recall_usd = rwa_to_usd(rwa_to_recall, market.oracle_price_e6)?;
        let shares_needed =
            usdy_shares_for_usdc_out(recall_usd, market.usdy_price_e6, market.usdy_swap_slip_bps)?;
        require!(
            shares_needed <= market.short_usdy_shares,
            ErrorCode::InsufficientLiquidity
        );
        market.short_usdy_shares -= shares_needed;
        market.short_rwa_debt -= rwa_to_recall;
        market.long_rwa_lent -= rwa_to_recall;
        market.recall_count = market
            .recall_count
            .checked_add(1)
            .ok_or(ErrorCode::MathOverflow)?;
        remaining = remaining.saturating_sub(recall_usd);
    }

    let dust_allowance = (market.oracle_price_e6 / PRICE_SCALE) + 100;
    require!(remaining <= dust_allowance, ErrorCode::InsufficientLiquidity);
    market.senior_supply -= senior_shares;
    // Whatever dust could not be sourced is not paid out.
    Ok(payout_usd.saturating_sub(remaining))
}

pub fn apply_mint_long(market: &mut Market, rwa_amount: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(rwa_amount > 0, ErrorCode::InvalidAmount);

    let nav = long_junior_nav_e6(market)?;
    require!(nav > 0, ErrorCode::InsufficientCollateral);

    let deposit_usd = rwa_to_usd(rwa_amount, market.oracle_price_e6)?;
    require!(
        deposit_usd <= market.max_single_deposit_usd,
        ErrorCode::DepositCapExceeded
    );
    require!(
        long_tvl_usd(market)?
            .checked_add(deposit_usd)
            .ok_or(ErrorCode::MathOverflow)?
            <= market.max_long_tvl_usd,
        ErrorCode::PoolCapExceeded
    );
    let shares_out = u64::try_from(
        (deposit_usd as u128)
            .checked_mul(PRICE_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (nav as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    require!(shares_out > 0, ErrorCode::InvalidAmount);

    market.long_rwa_spot = market
        .long_rwa_spot
        .checked_add(rwa_amount)
        .ok_or(ErrorCode::MathOverflow)?;
    market.long_junior_supply = market
        .long_junior_supply
        .checked_add(shares_out)
        .ok_or(ErrorCode::MathOverflow)?;

    Ok(shares_out)
}

pub fn apply_redeem_long(market: &mut Market, shares: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(shares > 0, ErrorCode::InvalidAmount);
    require!(shares <= market.long_junior_supply, ErrorCode::ZeroSupply);

    let nav = long_junior_nav_e6(market)?;
    let usd_value = u64::try_from(
        (shares as u128)
            .checked_mul(nav as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (PRICE_SCALE as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    let rwa_out = usd_to_rwa(usd_value, market.oracle_price_e6)?;
    let from_spot = rwa_out.min(market.long_rwa_spot);
    let rwa_rem = rwa_out - from_spot;
    let buf_needed_usd = if rwa_rem > 0 {
        rwa_to_usd(rwa_rem, market.oracle_price_e6)?
    } else {
        0
    };
    require!(
        buf_needed_usd <= market.long_usdc_buffer,
        ErrorCode::InsufficientLiquidity
    );

    market.long_rwa_spot -= from_spot;
    market.long_usdc_buffer -= buf_needed_usd;
    market.long_junior_supply -= shares;

    // Gate Long Junior withdrawals at `lower_cr_bps` (135%) whenever Seniors are present so panicking
    // Long Juniors cannot drain the safety cushion out from under `htUSD` Seniors mid-crash!
    if market.senior_supply > 0 {
        let post_cr = long_effective_cr_bps(market)?;
        require!(
            post_cr >= market.lower_cr_bps,
            ErrorCode::InsufficientCollateral
        );
    }

    Ok(rwa_out)
}

pub fn apply_open_short(market: &mut Market, usdc_margin: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(usdc_margin > 0, ErrorCode::InvalidAmount);
    require!(
        usdc_margin <= market.max_single_deposit_usd,
        ErrorCode::DepositCapExceeded
    );

    let nav = short_junior_nav_e6(market)?;
    require!(nav > 0, ErrorCode::InsufficientCollateral);

    let target_l = target_short_leverage_bps(market.ewma_var_e12) as u128;
    let borrow_usd = u64::try_from(
        (usdc_margin as u128)
            .checked_mul(target_l)
            .ok_or(ErrorCode::MathOverflow)?
            / (BPS_SCALE as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    let current_debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    require!(
        current_debt_usd
            .checked_add(borrow_usd)
            .ok_or(ErrorCode::MathOverflow)?
            <= market.max_short_debt_usd,
        ErrorCode::PoolCapExceeded
    );

    let borrow_rwa = usd_to_rwa(borrow_usd, market.oracle_price_e6)?;
    let max_borrow = remaining_short_borrow_capacity(market)?;
    require!(borrow_rwa <= max_borrow, ErrorCode::ShortBorrowCapExceeded);
    require!(
        borrow_usd <= market.desk_usdc_reserve,
        ErrorCode::InsufficientLiquidity
    );

    let shares_out = u64::try_from(
        (usdc_margin as u128)
            .checked_mul(PRICE_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (nav as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    require!(shares_out > 0, ErrorCode::InvalidAmount);

    let total_new_usd = usdc_margin
        .checked_add(borrow_usd)
        .ok_or(ErrorCode::MathOverflow)?;
    let new_usdy_shares =
        usdy_shares_for_usdc_in(total_new_usd, market.usdy_price_e6, market.usdy_swap_slip_bps)?;

    market.long_rwa_spot -= borrow_rwa;
    market.long_rwa_lent = market
        .long_rwa_lent
        .checked_add(borrow_rwa)
        .ok_or(ErrorCode::MathOverflow)?;
    market.desk_rwa_reserve = market
        .desk_rwa_reserve
        .checked_add(borrow_rwa)
        .ok_or(ErrorCode::MathOverflow)?;
    market.desk_usdc_reserve -= borrow_usd;

    market.short_rwa_debt = market
        .short_rwa_debt
        .checked_add(borrow_rwa)
        .ok_or(ErrorCode::MathOverflow)?;
    market.short_usdy_shares = market
        .short_usdy_shares
        .checked_add(new_usdy_shares)
        .ok_or(ErrorCode::MathOverflow)?;
    market.short_junior_supply = market
        .short_junior_supply
        .checked_add(shares_out)
        .ok_or(ErrorCode::MathOverflow)?;

    Ok(shares_out)
}

pub fn apply_close_short(market: &mut Market, shares: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(shares > 0, ErrorCode::InvalidAmount);
    require!(
        shares <= market.short_junior_supply && market.short_junior_supply > 0,
        ErrorCode::ZeroSupply
    );

    let jr_eq = short_junior_equity_usd(market)?;
    let payout_usd = u64::try_from(
        (jr_eq as u128)
            .checked_mul(shares as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (market.short_junior_supply as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    let debt_to_repay = u64::try_from(
        (market.short_rwa_debt as u128)
            .checked_mul(shares as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (market.short_junior_supply as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;

    let repay_cost_usd = rwa_to_usd(debt_to_repay, market.oracle_price_e6)?;
    let total_vault_out_usd = payout_usd
        .checked_add(repay_cost_usd)
        .ok_or(ErrorCode::MathOverflow)?;
    let vault_usd = short_vault_usd(market)?;
    require!(
        debt_to_repay <= market.desk_rwa_reserve,
        ErrorCode::InsufficientLiquidity
    );
    require!(
        total_vault_out_usd <= vault_usd,
        ErrorCode::InsufficientCollateral
    );
    let shares_out = usdy_shares_for_usdc_out(
        total_vault_out_usd,
        market.usdy_price_e6,
        market.usdy_swap_slip_bps,
    )?
    .min(market.short_usdy_shares);

    market.desk_rwa_reserve -= debt_to_repay;
    market.desk_usdc_reserve = market
        .desk_usdc_reserve
        .checked_add(repay_cost_usd)
        .ok_or(ErrorCode::MathOverflow)?;

    market.long_rwa_lent = market.long_rwa_lent.saturating_sub(debt_to_repay);
    market.long_rwa_spot = market
        .long_rwa_spot
        .checked_add(debt_to_repay)
        .ok_or(ErrorCode::MathOverflow)?;

    market.short_rwa_debt -= debt_to_repay;
    market.short_usdy_shares -= shares_out;
    market.short_junior_supply -= shares;

    Ok(payout_usd)
}

/// Deposit USDC into Leveraged Earn (`xhtUSD`) at live `mezz_nav_e6`.
pub fn apply_deposit_mezz(market: &mut Market, usdc_amount: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(usdc_amount > 0, ErrorCode::InvalidAmount);
    require!(
        usdc_amount <= market.max_single_deposit_usd,
        ErrorCode::DepositCapExceeded
    );

    require!(
        usdc_amount <= mezz_deposit_capacity_usd(market)?,
        ErrorCode::EarnCapacityExceeded
    );
    let nav = mezz_nav_e6(market)?;
    require!(nav > 0, ErrorCode::InsufficientCollateral);
    let shares_out = u64::try_from(
        (usdc_amount as u128)
            .checked_mul(PRICE_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (nav as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    require!(shares_out > 0, ErrorCode::InvalidAmount);

    let new_usdy_shares =
        usdy_shares_for_usdc_in(usdc_amount, market.usdy_price_e6, market.usdy_swap_slip_bps)?;
    require!(new_usdy_shares > 0, ErrorCode::InvalidAmount);
    market.short_usdy_shares = market
        .short_usdy_shares
        .checked_add(new_usdy_shares)
        .ok_or(ErrorCode::MathOverflow)?;
    market.short_mezz_supply = market
        .short_mezz_supply
        .checked_add(shares_out)
        .ok_or(ErrorCode::MathOverflow)?;
    // Swap costs cannot be allowed to impair the tranche at entry.
    require!(mezz_nav_e6(market)? >= market.mezz_index_e6, ErrorCode::InsufficientCollateral);

    Ok(shares_out)
}

/// Withdraw USDC from Leveraged Earn (`xhtUSD`) at live `mezz_nav_e6`.
/// With active debt, withdrawals must leave the short pool at or above `short_lower_cr_bps` (150%).
pub fn apply_withdraw_mezz(market: &mut Market, mezz_shares: u64) -> Result<u64> {
    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(mezz_shares > 0, ErrorCode::InvalidAmount);
    require!(
        mezz_shares <= market.short_mezz_supply && market.short_mezz_supply > 0,
        ErrorCode::ZeroSupply
    );

    let nav = mezz_nav_e6(market)?;
    let payout_usd = u64::try_from(
        (mezz_shares as u128)
            .checked_mul(nav as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (PRICE_SCALE as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    let shares_spent =
        usdy_shares_for_usdc_out(payout_usd, market.usdy_price_e6, market.usdy_swap_slip_bps)?;
    require!(
        shares_spent <= market.short_usdy_shares,
        ErrorCode::InsufficientLiquidity
    );

    market.short_usdy_shares -= shares_spent;
    market.short_mezz_supply -= mezz_shares;

    if market.short_rwa_debt > 0 {
        let post_cr = short_cr_bps(market)?;
        require!(
            post_cr >= market.short_lower_cr_bps,
            ErrorCode::InsufficientCollateral
        );
    }

    Ok(payout_usd)
}
