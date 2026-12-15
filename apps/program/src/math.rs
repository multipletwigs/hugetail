use anchor_lang::prelude::*;

use crate::{
    constants::{
        BPS_SCALE, DEX_STRESS_IMPACT_BPS, MAX_ACCRUAL_ELAPSED_SECS, MAX_ADAPTIVE_SHORT_LEV_BPS,
        MIN_ADAPTIVE_SHORT_LEV_BPS, PRICE_SCALE, SECONDS_PER_DAY, SECONDS_PER_YEAR,
        SHORT_LOWER_LEV_MULT_PCT, SHORT_UPPER_LEV_MULT_PCT, VAR_SCALE, VOL_TARGET_NUMERATOR,
    },
    error::ErrorCode,
    state::Market,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LongRebalanceAction {
    None,
    SellRwaForUsdc { rwa_amount: u64, usdc_amount: u64 },
    BuyRwaWithUsdc { usdc_amount: u64, rwa_amount: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortRebalanceAction {
    None,
    BuyRwaToCover {
        usdy_shares_spent: u64,
        usdc_value: u64,
        rwa_amount: u64,
    },
    InternalUsdcSettle {
        rwa_debt_repaid: u64,
        usdy_shares_spent: u64,
        usdc_to_long_buffer: u64,
        fee_to_long_pool: u64,
    },
    BorrowAndSellToRelever {
        rwa_amount: u64,
        usdc_value: u64,
        usdy_shares_minted: u64,
    },
}

pub fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let mut x0 = n >> 1;
    let mut x1 = (x0 + n / x0) >> 1;
    while x1 < x0 {
        x0 = x1;
        x1 = (x0 + n / x0) >> 1;
    }
    x0
}

pub fn rwa_to_usd(rwa_amount: u64, price_e6: u64) -> Result<u64> {
    let val = (rwa_amount as u128)
        .checked_mul(price_e6 as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (PRICE_SCALE as u128);
    u64::try_from(val).map_err(|_| Error::from(ErrorCode::MathOverflow))
}

pub fn usd_to_rwa(usd_amount: u64, price_e6: u64) -> Result<u64> {
    require!(price_e6 > 0, ErrorCode::InvalidPrice);
    let val = (usd_amount as u128)
        .checked_mul(PRICE_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (price_e6 as u128);
    u64::try_from(val).map_err(|_| Error::from(ErrorCode::MathOverflow))
}

pub fn usdy_shares_to_usd(shares: u64, usdy_price_e6: u64) -> Result<u64> {
    rwa_to_usd(shares, usdy_price_e6)
}

pub fn usd_to_usdy_shares(usd_amount: u64, usdy_price_e6: u64) -> Result<u64> {
    usd_to_rwa(usd_amount, usdy_price_e6)
}

/// USDY shares required to obtain `usdc_out` after real `USDY -> USDC` swap slippage.
pub fn usdy_shares_for_usdc_out(
    usdc_out: u64,
    usdy_price_e6: u64,
    slip_bps: u8,
) -> Result<u64> {
    let gross_usd = u64::try_from(
        (usdc_out as u128)
            .checked_mul((BPS_SCALE as u128) + (slip_bps as u128))
            .ok_or(ErrorCode::MathOverflow)?
            / (BPS_SCALE as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    usd_to_usdy_shares(gross_usd, usdy_price_e6)
}

/// USDY shares received when swapping `usdc_in` into USDY after real `USDC -> USDY` swap slippage.
pub fn usdy_shares_for_usdc_in(usdc_in: u64, usdy_price_e6: u64, slip_bps: u8) -> Result<u64> {
    let net_usd = u64::try_from(
        (usdc_in as u128)
            .checked_mul((BPS_SCALE as u128).saturating_sub(slip_bps as u128))
            .ok_or(ErrorCode::MathOverflow)?
            / (BPS_SCALE as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    usd_to_usdy_shares(net_usd, usdy_price_e6)
}

pub fn short_vault_usd(market: &Market) -> Result<u64> {
    usdy_shares_to_usd(market.short_usdy_shares, market.usdy_price_e6)
}

/// Effective Leveraged Earn NAV per share: `min(mezz_index_e6, available_short_equity / short_mezz_supply)`.
pub fn mezz_nav_e6(market: &Market) -> Result<u64> {
    if market.short_mezz_supply == 0 {
        return Ok(market.mezz_index_e6.max(PRICE_SCALE));
    }
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let vault_usd = short_vault_usd(market)?;
    let total_eq = vault_usd.saturating_sub(debt_usd);
    let eq_per_share = u64::try_from(
        (total_eq as u128)
            .checked_mul(PRICE_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (market.short_mezz_supply as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    Ok(market.mezz_index_e6.min(eq_per_share))
}

/// Total Senior `htUSD` claim in USD (grows organically as `senior_index_e6` appreciates from real yield).
pub fn senior_liability_usd(market: &Market) -> Result<u64> {
    rwa_to_usd(market.senior_supply, market.senior_index_e6)
}

/// Effective Senior NAV per share: `min(senior_index_e6, long_tvl_usd / senior_supply)`.
/// Enforces pro-rata loss sharing if a catastrophic gap ever leaves `long_tvl < senior_liability`
/// so early redeemers cannot exit at par and dump 100% of the shortfall onto the last holder.
pub fn senior_nav_e6(market: &Market) -> Result<u64> {
    if market.senior_supply == 0 {
        return Ok(market.senior_index_e6.max(PRICE_SCALE));
    }
    let tvl = long_tvl_usd(market)?;
    let tvl_per_share = u64::try_from(
        (tvl as u128)
            .checked_mul(PRICE_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / (market.senior_supply as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    Ok(market.senior_index_e6.min(tvl_per_share))
}

/// Total Leveraged Earn (`xhtUSD`) claim in USD, including accrued yield.
pub fn mezz_liability_usd(market: &Market) -> Result<u64> {
    rwa_to_usd(market.short_mezz_supply, market.mezz_index_e6)
}

pub fn oracle_dex_divergence_bps(market: &Market) -> Result<u64> {
    require!(market.dex_price_e6 > 0, ErrorCode::InvalidPrice);
    let diff = market.oracle_price_e6.abs_diff(market.dex_price_e6) as u128;
    let bps = diff
        .checked_mul(BPS_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (market.dex_price_e6 as u128);
    Ok(u64::try_from(bps).unwrap_or(u64::MAX))
}

pub fn internal_settle_price_e6(market: &Market) -> u64 {
    market.oracle_price_e6.max(market.dex_price_e6)
}

/// Dynamic Internal Settlement fee = max(floor_bps, live_dex_impact_bps) so Shorts never
/// offload real DEX re-buy slippage onto Long Juniors!
pub fn effective_internal_settle_fee_bps(market: &Market) -> u64 {
    market.internal_settle_fee_bps.max(market.dex_impact_bps).min(500)
}

/// Elapsed-time-weighted EWMA daily variance update:
/// - Skips decay on sub-minute repeated ticks with unchanged price (prevents 3s ticks from collapsing vol to 8% floor).
/// - Scales decay weight `alpha` linearly by `elapsed_secs / SECONDS_PER_DAY` (capped at 8% per day).
pub fn update_ewma_var(
    prev_var_e12: u64,
    prev_price_e6: u64,
    new_price_e6: u64,
    elapsed_secs: i64,
) -> u64 {
    if prev_price_e6 == 0 || new_price_e6 == 0 || elapsed_secs <= 0 {
        return prev_var_e12;
    }
    let diff = prev_price_e6.abs_diff(new_price_e6) as u128;
    if diff == 0 && elapsed_secs < 60 {
        return prev_var_e12;
    }

    let rel_e6 = (diff * (PRICE_SCALE as u128)) / (prev_price_e6 as u128);
    let r2_e12 = (rel_e6 * rel_e6).min(VAR_SCALE / 4);

    let dt = (elapsed_secs.max(3_600) as u128).min(SECONDS_PER_DAY * 7);
    let daily_r2 = ((r2_e12 * SECONDS_PER_DAY) / dt).min(VAR_SCALE / 2);

    // Weight alpha in bps (10_000 = 100%): 800 bps (8%) per full day, scaled proportionally by elapsed time.
    let alpha_bps = (((elapsed_secs as u128) * 800) / SECONDS_PER_DAY).clamp(1, 800);
    let updated = ((prev_var_e12 as u128) * (10_000 - alpha_bps) + daily_r2 * alpha_bps) / 10_000;
    let min_var: u128 = 25_000_000;
    let max_var: u128 = 9_000_000_000;
    updated.clamp(min_var, max_var) as u64
}

pub fn estimated_ann_vol_bps(ewma_var_e12: u64) -> u64 {
    let ann_var_e12 = (ewma_var_e12 as u128).saturating_mul(252);
    let vol_e6 = isqrt_u128(ann_var_e12);
    ((vol_e6 / 100) as u64).max(800)
}

/// Conservative EWMA Vol-Adaptive Short Leverage target: 1.50x to 2.50x (single-stock safe!).
pub fn target_short_leverage_bps(ewma_var_e12: u64) -> u64 {
    let vol_bps = estimated_ann_vol_bps(ewma_var_e12) as u128;
    let raw = (VOL_TARGET_NUMERATOR / vol_bps) as u64;
    raw.clamp(MIN_ADAPTIVE_SHORT_LEV_BPS, MAX_ADAPTIVE_SHORT_LEV_BPS)
}

pub fn long_total_rwa(market: &Market) -> Result<u64> {
    market
        .long_rwa_spot
        .checked_add(market.long_rwa_lent)
        .ok_or_else(|| Error::from(ErrorCode::MathOverflow))
}

pub fn long_tvl_usd(market: &Market) -> Result<u64> {
    let total_rwa = long_total_rwa(market)?;
    let rwa_usd = rwa_to_usd(total_rwa, market.oracle_price_e6)?;
    rwa_usd
        .checked_add(market.long_usdc_buffer)
        .ok_or_else(|| Error::from(ErrorCode::MathOverflow))
}

pub fn long_effective_cr_bps(market: &Market) -> Result<u64> {
    let sr_liab = senior_liability_usd(market)?;
    let net_liability = sr_liab.saturating_sub(market.long_usdc_buffer);
    if net_liability == 0 {
        return Ok(u64::MAX);
    }
    let total_rwa = long_total_rwa(market)?;
    let rwa_usd = rwa_to_usd(total_rwa, market.oracle_price_e6)?;
    let bps = (rwa_usd as u128)
        .checked_mul(BPS_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (net_liability as u128);
    Ok(u64::try_from(bps).unwrap_or(u64::MAX))
}

pub fn long_junior_nav_e6(market: &Market) -> Result<u64> {
    if market.long_junior_supply == 0 {
        return Ok(PRICE_SCALE);
    }
    let tvl = long_tvl_usd(market)?;
    let sr_liab = senior_liability_usd(market)?;
    let equity = tvl.saturating_sub(sr_liab);
    let nav = (equity as u128)
        .checked_mul(PRICE_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (market.long_junior_supply as u128);
    u64::try_from(nav).map_err(|_| Error::from(ErrorCode::MathOverflow))
}

pub fn short_cr_bps(market: &Market) -> Result<u64> {
    if market.short_rwa_debt == 0 {
        return Ok(u64::MAX);
    }
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    if debt_usd == 0 {
        return Ok(u64::MAX);
    }
    let vault_usd = short_vault_usd(market)?;
    let bps = (vault_usd as u128)
        .checked_mul(BPS_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (debt_usd as u128);
    Ok(u64::try_from(bps).unwrap_or(u64::MAX))
}

/// Gross USDC still needed to reach the short collateral target. Count the
/// entire vault, including existing Earn capital. Do not sell new protection
/// against losses already borne by outstanding xhtUSD.
pub fn mezz_deposit_capacity_usd(market: &Market) -> Result<u64> {
    let debt = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let vault = short_vault_usd(market)?;
    if debt == 0 || vault < debt || vault - debt < mezz_liability_usd(market)? {
        return Ok(0);
    }
    let target = (debt as u128 * market.short_target_cr_bps as u128) / BPS_SCALE as u128;
    let room = target.saturating_sub(vault as u128);
    u64::try_from(room).map_err(|_| ErrorCode::MathOverflow.into())
}

pub fn short_junior_equity_usd(market: &Market) -> Result<u64> {
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let vault_usd = short_vault_usd(market)?;
    let mezz_liab = mezz_liability_usd(market)?;
    let total_eq = vault_usd.saturating_sub(debt_usd);
    Ok(total_eq.saturating_sub(mezz_liab))
}

pub fn short_junior_nav_e6(market: &Market) -> Result<u64> {
    if market.short_junior_supply == 0 {
        return Ok(PRICE_SCALE);
    }
    let equity = short_junior_equity_usd(market)?;
    let nav = (equity as u128)
        .checked_mul(PRICE_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (market.short_junior_supply as u128);
    u64::try_from(nav).map_err(|_| Error::from(ErrorCode::MathOverflow))
}

pub fn short_junior_leverage_bps(market: &Market) -> Result<u64> {
    if market.short_rwa_debt == 0 {
        return Ok(0);
    }
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let jr_eq = short_junior_equity_usd(market)?;
    if jr_eq == 0 {
        return Ok(u64::MAX);
    }
    let lev = (debt_usd as u128)
        .checked_mul(BPS_SCALE as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (jr_eq as u128);
    Ok(u64::try_from(lev).unwrap_or(u64::MAX))
}

pub fn remaining_short_borrow_capacity(market: &Market) -> Result<u64> {
    let total_rwa = long_total_rwa(market)?;
    let max_lent = ((total_rwa as u128)
        .checked_mul(market.short_borrow_cap_bps as u128)
        .ok_or(ErrorCode::MathOverflow)?
        / (BPS_SCALE as u128)) as u64;
    let by_cap = max_lent.saturating_sub(market.long_rwa_lent);
    Ok(by_cap.min(market.long_rwa_spot))
}

pub fn compute_long_rebalance(market: &Market) -> Result<LongRebalanceAction> {
    let cr = long_effective_cr_bps(market)?;
    let sr_liab = senior_liability_usd(market)?;
    let net_liability = sr_liab.saturating_sub(market.long_usdc_buffer);
    if net_liability == 0 {
        return Ok(LongRebalanceAction::None);
    }

    let total_rwa = long_total_rwa(market)?;
    let rwa_usd = rwa_to_usd(total_rwa, market.oracle_price_e6)? as u128;
    let c = market.target_cr_bps as u128;
    let denom = c
        .checked_sub(BPS_SCALE as u128)
        .ok_or(ErrorCode::InvalidRiskParams)?;
    require!(denom > 0, ErrorCode::InvalidRiskParams);

    if cr < market.lower_cr_bps {
        let target_rwa = c
            .checked_mul(net_liability as u128)
            .ok_or(ErrorCode::MathOverflow)?;
        let scaled_r = rwa_usd
            .checked_mul(BPS_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?;
        if target_rwa <= scaled_r {
            return Ok(LongRebalanceAction::None);
        }
        let delta_usd = u64::try_from((target_rwa - scaled_r) / denom)
            .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let desired_rwa = usd_to_rwa(delta_usd, market.oracle_price_e6)?;
        let max_rwa_from_desk = usd_to_rwa(market.desk_usdc_reserve, market.oracle_price_e6)?;
        let rwa_amount = desired_rwa
            .min(market.long_rwa_spot)
            .min(max_rwa_from_desk);
        if rwa_amount == 0 {
            return Ok(LongRebalanceAction::None);
        }
        let usdc_amount =
            rwa_to_usd(rwa_amount, market.oracle_price_e6)?.min(market.desk_usdc_reserve);
        return Ok(LongRebalanceAction::SellRwaForUsdc {
            rwa_amount,
            usdc_amount,
        });
    }

    if cr > market.upper_cr_bps && market.long_usdc_buffer > 0 {
        let target_rwa = c
            .checked_mul(net_liability as u128)
            .ok_or(ErrorCode::MathOverflow)?;
        let scaled_r = rwa_usd
            .checked_mul(BPS_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?;
        if scaled_r <= target_rwa {
            return Ok(LongRebalanceAction::None);
        }
        let delta_usd = u64::try_from((scaled_r - target_rwa) / denom)
            .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let max_usd_from_desk = rwa_to_usd(market.desk_rwa_reserve, market.oracle_price_e6)?;
        let usdc_amount = delta_usd
            .min(market.long_usdc_buffer)
            .min(max_usd_from_desk);
        let rwa_amount =
            usd_to_rwa(usdc_amount, market.oracle_price_e6)?.min(market.desk_rwa_reserve);
        if rwa_amount == 0 {
            return Ok(LongRebalanceAction::None);
        }
        return Ok(LongRebalanceAction::BuyRwaWithUsdc {
            usdc_amount,
            rwa_amount,
        });
    }

    Ok(LongRebalanceAction::None)
}

fn build_dex_cover(market: &Market, desired_delta_usd: u64) -> Result<ShortRebalanceAction> {
    let vault_usd = short_vault_usd(market)?;
    let desired_rwa = usd_to_rwa(desired_delta_usd, market.oracle_price_e6)?;
    let max_usdc_out = u64::try_from(
        (vault_usd as u128)
            .checked_mul(BPS_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / ((BPS_SCALE as u128) + (market.usdy_swap_slip_bps as u128)),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    let rwa_amount = desired_rwa
        .min(market.short_rwa_debt)
        .min(market.desk_rwa_reserve)
        .min(usd_to_rwa(max_usdc_out, market.oracle_price_e6)?);
    if rwa_amount == 0 {
        return Ok(ShortRebalanceAction::None);
    }
    let usdc_value = rwa_to_usd(rwa_amount, market.oracle_price_e6)?.min(max_usdc_out);
    let usdy_shares_spent =
        usdy_shares_for_usdc_out(usdc_value, market.usdy_price_e6, market.usdy_swap_slip_bps)?
            .min(market.short_usdy_shares);
    Ok(ShortRebalanceAction::BuyRwaToCover {
        usdy_shares_spent,
        usdc_value,
        rwa_amount,
    })
}

fn build_internal_settle(
    market: &Market,
    desired_delta_usd: u64,
    is_emergency: bool,
) -> Result<ShortRebalanceAction> {
    // Stage-1 discretionary internal settle checks live DEX quote + 100 bps guard;
    // Stage-2 Emergency Circuit Breaker NEVER deadlocks on divergence — it prices conservatively at max(oracle, dex)!
    if !is_emergency {
        if market.dex_quote_live == 0 {
            return build_dex_cover(market, desired_delta_usd);
        }
        let dev_bps = oracle_dex_divergence_bps(market)?;
        if dev_bps > market.max_oracle_dev_bps {
            return build_dex_cover(market, desired_delta_usd);
        }
    }

    let settle_px = if market.dex_quote_live == 1 {
        internal_settle_price_e6(market)
    } else {
        market.oracle_price_e6
    };
    let vault_usd = short_vault_usd(market)?;
    let fee_bps = effective_internal_settle_fee_bps(market) as u128;
    let total_cost_bps = (BPS_SCALE as u128) + fee_bps + (market.usdy_swap_slip_bps as u128);
    let max_principal_by_vault = u64::try_from(
        (vault_usd as u128)
            .checked_mul(BPS_SCALE as u128)
            .ok_or(ErrorCode::MathOverflow)?
            / total_cost_bps,
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;

    let debt_usd_at_settle = rwa_to_usd(market.short_rwa_debt, settle_px)?;
    let principal_usd = desired_delta_usd
        .min(debt_usd_at_settle)
        .min(max_principal_by_vault);
    let rwa_debt_repaid = usd_to_rwa(principal_usd, settle_px)?.min(market.short_rwa_debt);
    if rwa_debt_repaid == 0 {
        return Ok(ShortRebalanceAction::None);
    }

    let actual_principal = rwa_to_usd(rwa_debt_repaid, settle_px)?;
    let fee_to_long_pool = u64::try_from(
        (actual_principal as u128)
            .checked_mul(fee_bps)
            .ok_or(ErrorCode::MathOverflow)?
            / (BPS_SCALE as u128),
    )
    .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
    let usdc_to_long_buffer = actual_principal
        .checked_add(fee_to_long_pool)
        .ok_or(ErrorCode::MathOverflow)?
        .min(vault_usd);
    // Account for real USDY -> USDC swap slippage when settling into Long Pool USDC buffer!
    let usdy_shares_spent = usdy_shares_for_usdc_out(
        usdc_to_long_buffer,
        market.usdy_price_e6,
        market.usdy_swap_slip_bps,
    )?
    .min(market.short_usdy_shares);

    Ok(ShortRebalanceAction::InternalUsdcSettle {
        rwa_debt_repaid,
        usdy_shares_spent,
        usdc_to_long_buffer,
        fee_to_long_pool,
    })
}

pub fn compute_short_rebalance(market: &Market, prefer_internal: bool) -> Result<ShortRebalanceAction> {
    if market.short_rwa_debt == 0 {
        return Ok(ShortRebalanceAction::None);
    }
    let pool_cr = short_cr_bps(market)?;
    let vault_usd = short_vault_usd(market)?;
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let jr_eq = short_junior_equity_usd(market)?;
    let jr_lev = short_junior_leverage_bps(market)?;

    // STAGE 2: HARD LEVERAGED EARN CIRCUIT BREAKER (Pool CR < 130% or Junior <= 3% left)
    // NEVER switches itself off on oracle-vs-DEX divergence: prefers DEX if shallow impact & liquid,
    // otherwise executes conservative emergency Internal Settlement at max(oracle, dex) + impact fee!
    let jr_exhausted = market.short_mezz_supply > 0
        && market.short_junior_supply > 0
        && jr_eq <= (market.short_junior_supply / 33);
    if pool_cr < market.circuit_breaker_cr_bps || jr_exhausted {
        let desired_delta_usd = if jr_exhausted {
            debt_usd
        } else {
            let target_u = 16_000u128
                .checked_mul(debt_usd as u128)
                .ok_or(ErrorCode::MathOverflow)?;
            let scaled_u = (vault_usd as u128)
                .checked_mul(BPS_SCALE as u128)
                .ok_or(ErrorCode::MathOverflow)?;
            if target_u <= scaled_u {
                0
            } else {
                u64::try_from((target_u - scaled_u) / 6_000u128)
                    .map_err(|_| Error::from(ErrorCode::MathOverflow))?
            }
        };
        if desired_delta_usd > 0 {
            let desired_rwa = usd_to_rwa(desired_delta_usd, market.oracle_price_e6)?;
            if !prefer_internal
                && market.dex_impact_bps <= DEX_STRESS_IMPACT_BPS
                && desired_rwa <= market.desk_rwa_reserve
            {
                let dex_act = build_dex_cover(market, desired_delta_usd)?;
                if dex_act != ShortRebalanceAction::None {
                    return Ok(dex_act);
                }
            }
            return build_internal_settle(market, desired_delta_usd, true);
        }
    }

    // STAGE 1: Conservative EWMA Vol-Adaptive Short Leverage (1.50x .. 2.50x)
    // Uses DEX cover FIRST whenever DEX impact is below DEX_STRESS_IMPACT_BPS (200 bps) & depth exists,
    // reserving Internal Settlement strictly for DEX stress / liquidity cliffs!
    let target_l = target_short_leverage_bps(market.ewma_var_e12);
    let upper_l = ((target_l as u128) * SHORT_UPPER_LEV_MULT_PCT / 100) as u64;
    let lower_l = ((target_l as u128) * SHORT_LOWER_LEV_MULT_PCT / 100) as u64;

    if jr_lev > upper_l {
        let target_debt_usd = u64::try_from(
            (target_l as u128)
                .checked_mul(jr_eq as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let delta_usd = debt_usd.saturating_sub(target_debt_usd);
        if delta_usd == 0 {
            return Ok(ShortRebalanceAction::None);
        }
        let desired_rwa = usd_to_rwa(delta_usd, market.oracle_price_e6)?;
        let dex_stressed =
            prefer_internal || market.dex_impact_bps > DEX_STRESS_IMPACT_BPS || desired_rwa > market.desk_rwa_reserve;
        if dex_stressed {
            return build_internal_settle(market, delta_usd, false);
        }
        return build_dex_cover(market, delta_usd);
    }

    // Calm Re-lever: disabled whenever Long Pool is stressed
    let long_cr = long_effective_cr_bps(market)?;
    if jr_lev < lower_l && long_cr >= market.lower_cr_bps {
        let target_debt_usd = u64::try_from(
            (target_l as u128)
                .checked_mul(jr_eq as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        // A lower cap or a higher oracle price can leave no room to borrow.
        let delta_usd = target_debt_usd
            .min(market.max_short_debt_usd)
            .saturating_sub(debt_usd);
        if delta_usd == 0 {
            return Ok(ShortRebalanceAction::None);
        }
        let desired_rwa = usd_to_rwa(delta_usd, market.oracle_price_e6)?;
        let borrow_room = remaining_short_borrow_capacity(market)?;
        let max_rwa_from_desk = usd_to_rwa(market.desk_usdc_reserve, market.oracle_price_e6)?;
        let rwa_amount = desired_rwa.min(borrow_room).min(max_rwa_from_desk);
        if rwa_amount == 0 {
            return Ok(ShortRebalanceAction::None);
        }
        let usdc_value =
            rwa_to_usd(rwa_amount, market.oracle_price_e6)?.min(market.desk_usdc_reserve);
        let usdy_shares_minted =
            usdy_shares_for_usdc_in(usdc_value, market.usdy_price_e6, market.usdy_swap_slip_bps)?;
        return Ok(ShortRebalanceAction::BorrowAndSellToRelever {
            rwa_amount,
            usdc_value,
            usdy_shares_minted,
        });
    }

    Ok(ShortRebalanceAction::None)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShortCoverTrigger {
    pub is_emergency: bool,
    pub max_rwa_to_cover: u64,
    pub settle_px_e6: u64,
    pub fee_bps: u64,
    pub internal_allowed: bool,
}

/// Evaluates whether the Short Mirror Pool currently breaches its Stage-2 Circuit Breaker or
/// Stage-1 upper EWMA leverage band, returning the maximum RWA debt reduction permitted against
/// current on-chain state. Returns `None` when inside the neutral band (including after a
/// competing keeper's cover has already restored leverage).
pub fn compute_short_cover_trigger(market: &Market) -> Result<Option<ShortCoverTrigger>> {
    if market.short_rwa_debt == 0 || market.long_rwa_lent == 0 {
        return Ok(None);
    }
    let pool_cr = short_cr_bps(market)?;
    let vault_usd = short_vault_usd(market)?;
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let jr_eq = short_junior_equity_usd(market)?;
    let jr_lev = short_junior_leverage_bps(market)?;

    let settle_px_e6 = if market.dex_quote_live == 1 {
        internal_settle_price_e6(market)
    } else {
        market.oracle_price_e6
    };
    let fee_bps = effective_internal_settle_fee_bps(market);

    let jr_exhausted = market.short_mezz_supply > 0
        && market.short_junior_supply > 0
        && jr_eq <= (market.short_junior_supply / 33);
    if pool_cr < market.circuit_breaker_cr_bps || jr_exhausted {
        let desired_delta_usd = if jr_exhausted {
            debt_usd
        } else {
            let target_u = 16_000u128
                .checked_mul(debt_usd as u128)
                .ok_or(ErrorCode::MathOverflow)?;
            let scaled_u = (vault_usd as u128)
                .checked_mul(BPS_SCALE as u128)
                .ok_or(ErrorCode::MathOverflow)?;
            if target_u <= scaled_u {
                0
            } else {
                u64::try_from((target_u - scaled_u) / 6_000u128)
                    .map_err(|_| Error::from(ErrorCode::MathOverflow))?
            }
        };
        let max_rwa = usd_to_rwa(desired_delta_usd, market.oracle_price_e6)?
            .min(market.short_rwa_debt)
            .min(market.long_rwa_lent);
        if max_rwa == 0 {
            return Ok(None);
        }
        return Ok(Some(ShortCoverTrigger {
            is_emergency: true,
            max_rwa_to_cover: max_rwa,
            settle_px_e6,
            fee_bps,
            internal_allowed: true,
        }));
    }

    let target_l = target_short_leverage_bps(market.ewma_var_e12);
    let upper_l = ((target_l as u128) * SHORT_UPPER_LEV_MULT_PCT / 100) as u64;
    if jr_lev > upper_l {
        let target_debt_usd = u64::try_from(
            (target_l as u128)
                .checked_mul(jr_eq as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let delta_usd = debt_usd.saturating_sub(target_debt_usd);
        let max_rwa = usd_to_rwa(delta_usd, market.oracle_price_e6)?
            .min(market.short_rwa_debt)
            .min(market.long_rwa_lent);
        if max_rwa == 0 {
            return Ok(None);
        }
        let internal_allowed = market.dex_quote_live == 1
            && oracle_dex_divergence_bps(market)? <= market.max_oracle_dev_bps;
        return Ok(Some(ShortCoverTrigger {
            is_emergency: false,
            max_rwa_to_cover: max_rwa,
            settle_px_e6,
            fee_bps,
            internal_allowed,
        }));
    }

    Ok(None)
}

pub struct AccrualBreakdown {
    pub short_carry_shares: u64,
    pub short_carry_usd: u64,
    pub long_buffer_gain_usd: u64,
    pub long_leverage_fee_usd: u64,
    pub new_senior_index_e6: u64,
    pub new_mezz_index_e6: u64,
}

/// Computes REAL yield accruals with zero synthetic printing & zero rate-regime break-even cliff:
///   1. Elapsed time is capped at `MAX_ACCRUAL_ELAPSED_SECS` (7 days) per call.
///   2. Short Pool T-bill appreciation (`usdy_price_e6 - last_accrued_usdy_price_e6`) is split proportionally:
///        - `carry_rate_bps` (50%) -> Senior `htUSD` (transferred in USDY shares net of swap slippage, capped at surplus/2)
///        - `mezz_yield_bps` (35%) -> Leveraged Earn `xhtUSD` (`mezz_index_e6`, bounded by actual Short equity)
///        - Remainder (15%) -> Short Junior (stays positive at ANY positive T-bill rate!)
///   3. Long Pool buffer `B` earns real T-bill appreciation (`usdy_price_e6` growth), and Long Junior pays
///      `long_leverage_fee_bps` (6% APR) ONLY on the net stock-financed Senior claim `(S - B)`.
pub fn compute_yield_accruals(market: &Market, now_ts: i64) -> Result<AccrualBreakdown> {
    if now_ts <= market.last_carry_ts && market.usdy_price_e6 <= market.last_accrued_usdy_price_e6 {
        return Ok(AccrualBreakdown {
            short_carry_shares: 0,
            short_carry_usd: 0,
            long_buffer_gain_usd: 0,
            long_leverage_fee_usd: 0,
            new_senior_index_e6: market.senior_index_e6,
            new_mezz_index_e6: market.mezz_index_e6,
        });
    }
    let elapsed = if now_ts > market.last_carry_ts {
        ((now_ts - market.last_carry_ts) as u128).min(MAX_ACCRUAL_ELAPSED_SECS)
    } else {
        0
    };

    // Realized T-bill appreciation in Long Pool buffer `B` (parked in T-bills instead of idle 0% cash)
    let long_buffer_gain_usd = if market.usdy_price_e6 > market.last_accrued_usdy_price_e6
        && market.last_accrued_usdy_price_e6 > 0
        && market.long_usdc_buffer > 0
    {
        u64::try_from(
            (market.long_usdc_buffer as u128)
                .checked_mul((market.usdy_price_e6 - market.last_accrued_usdy_price_e6) as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (market.last_accrued_usdy_price_e6 as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?
    } else {
        0
    };

    // Realized T-bill dollar appreciation in Short Vault since last accrual (rate-adaptive, zero cliff!)
    let usdy_gain_usd = if market.usdy_price_e6 > market.last_accrued_usdy_price_e6
        && market.short_usdy_shares > 0
    {
        rwa_to_usd(
            market.short_usdy_shares,
            market.usdy_price_e6 - market.last_accrued_usdy_price_e6,
        )?
    } else {
        0
    };

    // 1. Senior share of realized T-bill rebate (50% of real USDY gain, never violating Short solvency!)
    let vault_usd = short_vault_usd(market)?;
    let debt_usd = rwa_to_usd(market.short_rwa_debt, market.oracle_price_e6)?;
    let short_surplus = vault_usd.saturating_sub(debt_usd);
    let mut short_carry_shares = 0u64;
    let mut short_carry_usd = 0u64;
    if usdy_gain_usd > 0 && market.short_rwa_debt > 0 && market.carry_rate_bps > 0 {
        let raw_sr_share = u64::try_from(
            (usdy_gain_usd as u128)
                .checked_mul(market.carry_rate_bps as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let net_usdc_out = raw_sr_share.min(short_surplus / 2);
        if net_usdc_out > 0 {
            short_carry_shares = usdy_shares_for_usdc_out(
                net_usdc_out,
                market.usdy_price_e6,
                market.usdy_swap_slip_bps,
            )?
            .min(market.short_usdy_shares);
            short_carry_usd = net_usdc_out;
        }
    }

    // 2. Long Junior leverage fee (6% APR ONLY on net stock-financed Senior claim `S - B`, never on idle cash!)
    let sr_liab = senior_liability_usd(market)?;
    let post_long_buf = market
        .long_usdc_buffer
        .checked_add(long_buffer_gain_usd)
        .ok_or(ErrorCode::MathOverflow)?;
    let net_sr_liab = sr_liab.saturating_sub(post_long_buf);
    let long_tvl = long_tvl_usd(market)?
        .checked_add(long_buffer_gain_usd)
        .ok_or(ErrorCode::MathOverflow)?;
    let long_jr_eq = long_tvl.saturating_sub(sr_liab);
    let raw_long_fee = if elapsed > 0 && net_sr_liab > 0 && market.long_leverage_fee_bps > 0 {
        u64::try_from(
            (net_sr_liab as u128)
                .checked_mul(market.long_leverage_fee_bps as u128)
                .ok_or(ErrorCode::MathOverflow)?
                .checked_mul(elapsed)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128)
                / SECONDS_PER_YEAR,
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?
    } else {
        0
    };
    // Bounded so a single call can never take more than 10% of Long Junior equity
    let long_leverage_fee_usd = raw_long_fee.min(long_jr_eq / 10);

    // Update `senior_index_e6` so htUSD holders receive BOTH Long leverage fee + Short T-bill rebate share!
    let total_senior_yield = long_leverage_fee_usd
        .checked_add(short_carry_usd)
        .ok_or(ErrorCode::MathOverflow)?;
    let new_senior_index_e6 = if market.senior_supply > 0 && total_senior_yield > 0 {
        let delta_idx = u64::try_from(
            (total_senior_yield as u128)
                .checked_mul(PRICE_SCALE as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (market.senior_supply as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        market
            .senior_index_e6
            .checked_add(delta_idx)
            .ok_or(ErrorCode::MathOverflow)?
    } else {
        market.senior_index_e6
    };

    // 3. Leveraged Earn `xhtUSD` priority share of realized T-bill rebate (35% of real USDY gain, bounded by Short equity)
    let new_mezz_index_e6 = if usdy_gain_usd > 0
        && market.short_mezz_supply > 0
        && market.mezz_yield_bps > 0
    {
        let mezz_gain_usd = u64::try_from(
            (usdy_gain_usd as u128)
                .checked_mul(market.mezz_yield_bps as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let delta_idx = u64::try_from(
            (mezz_gain_usd as u128)
                .checked_mul(PRICE_SCALE as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (market.short_mezz_supply as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let candidate = market
            .mezz_index_e6
            .checked_add(delta_idx)
            .ok_or(ErrorCode::MathOverflow)?;
        let post_vault = usdy_shares_to_usd(
            market.short_usdy_shares.saturating_sub(short_carry_shares),
            market.usdy_price_e6,
        )?;
        let post_eq = post_vault.saturating_sub(debt_usd);
        let new_mezz_liab = rwa_to_usd(market.short_mezz_supply, candidate)?;
        if new_mezz_liab <= post_eq {
            candidate
        } else {
            market.mezz_index_e6
        }
    } else {
        market.mezz_index_e6
    };

    Ok(AccrualBreakdown {
        short_carry_shares,
        short_carry_usd,
        long_buffer_gain_usd,
        long_leverage_fee_usd,
        new_senior_index_e6,
        new_mezz_index_e6,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::*;

    fn sample_v2_market() -> Market {
        let usdy_px = 1_150_000u64; // $1.15 live CoinGecko USDY
        let rwa_px = 348_500_000u64; // $348.50 RWA spot
        // 30 RWA debt = $10,455 -> 175% Pool CR = $18,296.25 in USDY shares
        // Split: $2,613.75 Leveraged Earn (25% of debt) + $5,227.50 Short Junior (50% of debt) -> 2.00x Short!
        let short_vault_usd_val = 18_296_250_000u64;
        let short_shares = usd_to_usdy_shares(short_vault_usd_val, usdy_px).unwrap();
        Market {
            oracle_price_e6: rwa_px,
            usdy_price_e6: usdy_px,
            last_accrued_usdy_price_e6: usdy_px,
            dex_price_e6: 348_650_000,
            dex_impact_bps: 127, // live DEX $50k impact = 1.27%
            oracle_updated_ts: 1_700_000_000,
            oracle_updated_slot: 100,
            max_staleness_slots: DEFAULT_MAX_STALENESS_SLOTS,
            price_update_count: 1,
            ewma_var_e12: 289_000_000, // ~27% realized vol -> L* = 1.92x (~2x)
            target_cr_bps: DEFAULT_TARGET_CR_BPS,
            lower_cr_bps: DEFAULT_LOWER_CR_BPS,
            upper_cr_bps: DEFAULT_UPPER_CR_BPS,
            short_target_cr_bps: DEFAULT_SHORT_TARGET_CR_BPS,
            short_lower_cr_bps: DEFAULT_SHORT_LOWER_CR_BPS,
            short_upper_cr_bps: DEFAULT_SHORT_UPPER_CR_BPS,
            short_borrow_cap_bps: DEFAULT_SHORT_BORROW_CAP_BPS,
            long_leverage_fee_bps: DEFAULT_LONG_LEVERAGE_FEE_BPS,
            carry_rate_bps: DEFAULT_CARRY_RATE_BPS,
            mezz_yield_bps: DEFAULT_MEZZ_YIELD_BPS,
            internal_settle_fee_bps: DEFAULT_INTERNAL_SETTLE_FEE_BPS,
            max_oracle_dev_bps: DEFAULT_MAX_ORACLE_DEV_BPS,
            circuit_breaker_cr_bps: DEFAULT_CIRCUIT_BREAKER_CR_BPS,
            max_long_tvl_usd: MAX_LONG_POOL_TVL_USD,
            max_short_debt_usd: MAX_SHORT_DEBT_USD,
            max_single_deposit_usd: MAX_SINGLE_DEPOSIT_USD,
            long_rwa_spot: 70 * PRICE_SCALE,
            long_rwa_lent: 30 * PRICE_SCALE,
            long_usdc_buffer: 0,
            senior_supply: 23_233_333_333,
            senior_index_e6: PRICE_SCALE,
            long_junior_supply: 11_616_666_667,
            short_usdy_shares: short_shares,
            short_rwa_debt: 30 * PRICE_SCALE,
            short_mezz_supply: 2_613_750_000,
            mezz_index_e6: PRICE_SCALE,
            short_junior_supply: 5_227_500_000,
            desk_rwa_reserve: 500 * PRICE_SCALE,
            desk_usdc_reserve: 500_000 * PRICE_SCALE,
            rebalance_count: 0,
            internal_settle_count: 0,
            recall_count: 0,
            accrued_carry_usdc: 0,
            last_carry_ts: 1_700_000_000,
            authority: Address::default(),
            keeper: Address::default(),
            rwa_mint: Address::default(),
            usdc_mint: Address::default(),
            senior_mint: Address::default(),
            long_mint: Address::default(),
            short_mint: Address::default(),
            mezz_mint: Address::default(),
            bump: 255,
            paused: 0,
            dex_quote_live: 1,
            usdy_swap_slip_bps: DEFAULT_USDY_SWAP_SLIP_BPS,
            rwa_decimals: 6,
            _reserved: [0; 3],
        }
    }

    #[test]
    fn earn_capacity_tracks_debt_and_existing_collateral() {
        let mut m = sample_v2_market();
        m.oracle_price_e6 = PRICE_SCALE;
        m.usdy_price_e6 = PRICE_SCALE;
        m.short_rwa_debt = 10_000 * PRICE_SCALE;
        m.short_usdy_shares = 15_000 * PRICE_SCALE;
        m.short_mezz_supply = 0;
        assert_eq!(mezz_deposit_capacity_usd(&m).unwrap(), 2_500 * PRICE_SCALE);
        m.short_usdy_shares += 2_500 * PRICE_SCALE;
        m.short_mezz_supply += 2_500 * PRICE_SCALE;
        assert_eq!(mezz_deposit_capacity_usd(&m).unwrap(), 0);
        m.short_rwa_debt = 9_000 * PRICE_SCALE;
        assert_eq!(mezz_deposit_capacity_usd(&m).unwrap(), 0);
        m.short_rwa_debt = 11_000 * PRICE_SCALE;
        assert_eq!(mezz_deposit_capacity_usd(&m).unwrap(), 1_750 * PRICE_SCALE);
        m.short_rwa_debt = 16_000 * PRICE_SCALE;
        assert_eq!(mezz_deposit_capacity_usd(&m).unwrap(), 0);
        m.short_rwa_debt = 0;
        assert_eq!(mezz_deposit_capacity_usd(&m).unwrap(), 0);
    }

    #[test]
    fn test_rate_adaptive_waterfall_positive_at_both_high_and_low_rates() {
        // Test BOTH 4.5% T-bill rates AND 2.0% low-rate regime (previously negative below 3.71%!)
        for (label, usdy_end_e6) in [("4.5% rates", 1_201_750u64), ("2.0% low rates", 1_173_000u64)] {
            let mut m = sample_v2_market();
            assert_eq!(short_cr_bps(&m).unwrap(), 17_499);
            assert_eq!(short_junior_leverage_bps(&m).unwrap(), 20_000);
            assert_eq!(effective_internal_settle_fee_bps(&m), 127);

            m.usdy_price_e6 = usdy_end_e6;
            let acc = compute_yield_accruals(&m, 1_700_000_000 + 7 * 86_400).unwrap();
            assert!(acc.new_senior_index_e6 > PRICE_SCALE, "{label}: senior_index");
            assert!(acc.new_mezz_index_e6 > PRICE_SCALE, "{label}: mezz_index");
            m.short_usdy_shares -= acc.short_carry_shares;
            m.mezz_index_e6 = acc.new_mezz_index_e6;
            assert!(
                short_junior_equity_usd(&m).unwrap() > m.short_junior_supply,
                "{label}: Short Junior must keep positive net carry under proportional waterfall!"
            );
        }
    }

    #[test]
    fn test_stage2_circuit_breaker_never_deadlocks_on_divergence_and_stage1_uses_dex() {
        // 1. Stage-1 normal cover (impact 127 bps <= 200 bps): MUST use DEX cover path, not Internal Settlement!
        let mut m1 = sample_v2_market();
        m1.oracle_price_e6 = 415_000_000; // +19% move -> jr_lev > 2.5x Stage-1 trigger, CR ~147% > 130%
        m1.dex_price_e6 = 415_500_000;
        let act1 = compute_short_rebalance(&m1, false).unwrap();
        assert!(
            matches!(act1, ShortRebalanceAction::BuyRwaToCover { .. }),
            "Stage-1 cover below 200 bps impact must route to DEX, got {act1:?}"
        );

        // 2. Stage-2 Emergency CB (+38% gap, CR < 130%) WITH >300 bps oracle-vs-DEX divergence:
        //    MUST NOT revert/deadlock! Falls back to emergency conservative Internal Settlement at max(oracle, dex)!
        let mut m2 = sample_v2_market();
        m2.oracle_price_e6 = 480_000_000;
        m2.dex_price_e6 = 495_000_000; // +312 bps divergence!
        m2.dex_impact_bps = 260; // DEX cliff (>200 bps)
        let act2 = compute_short_rebalance(&m2, true).unwrap();
        assert!(
            matches!(act2, ShortRebalanceAction::InternalUsdcSettle { .. }),
            "Stage-2 CB must NEVER deadlock on divergence, got {act2:?}"
        );

        // 3. Stage-1 discretionary internal settle with dead DEX quote falls back to DEX cover instead of passing vacuously!
        let mut m3 = sample_v2_market();
        m3.oracle_price_e6 = 415_000_000;
        m3.dex_quote_live = 0;
        let act3 = compute_short_rebalance(&m3, true).unwrap();
        assert!(
            matches!(act3, ShortRebalanceAction::BuyRwaToCover { .. }),
            "Dead DEX quote must disable Stage-1 internal settle and fall back to DEX"
        );
    }

    #[test]
    fn test_fix1_net_claim_fee_and_yielding_long_buffer() {
        let mut m = sample_v2_market();
        // Put half of Senior claim into the Long buffer and appreciate USDY by +4.5%
        m.long_usdc_buffer = 11_616_666_666;
        m.usdy_price_e6 = 1_201_750;
        let acc = compute_yield_accruals(&m, 1_700_000_000 + 7 * 86_400).unwrap();
        // Buffer earns real ~4.5% USDY appreciation (~$522.75)
        assert!(acc.long_buffer_gain_usd > 500 * PRICE_SCALE);
        // Leverage fee is charged ONLY on net claim (S - B), ~half of full S fee!
        let mut m_no_buf = sample_v2_market();
        m_no_buf.long_usdc_buffer = 0;
        let acc_no_buf = compute_yield_accruals(&m_no_buf, 1_700_000_000 + 7 * 86_400).unwrap();
        assert!(acc.long_leverage_fee_usd < acc_no_buf.long_leverage_fee_usd * 55 / 100);
    }

    #[test]
    fn test_fix2_ewma_does_not_collapse_on_repeated_3s_ticks() {
        let start_var = 289_000_000u64; // ~27% realized vol
        let mut v = start_var;
        for _ in 0..100 {
            v = update_ewma_var(v, 348_500_000, 348_500_000, 3);
        }
        assert_eq!(v, start_var, "Repeated 3s unchanged ticks must NOT decay EWMA to its floor!");
    }

    #[test]
    fn test_fix3_pro_rata_senior_haircut_in_insolvency() {
        let mut m = sample_v2_market();
        // Catastrophic -45% instant crash -> Long TVL drops below Senior liability!
        m.oracle_price_e6 = 191_675_000;
        let nav = senior_nav_e6(&m).unwrap();
        assert!(nav < m.senior_index_e6, "Senior NAV must take pro-rata haircut when TVL < S");
        assert!(nav > 800_000 && nav < 860_000, "unexpected pro-rata senior NAV: {nav}");
    }
}
