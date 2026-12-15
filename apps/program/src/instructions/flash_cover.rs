use anchor_lang::prelude::*;
use anchor_spl::{
    mint::Mint as SplMint,
    token::{self, Token, TokenAccount as SplTokenAccount, TokenCpiExt},
    token_interface::{Mint as InterfaceMint, TokenAccount as InterfaceTokenAccount, TokenInterface},
};

use crate::{
    constants::{
        BPS_SCALE, COVER_VAULTS_SEED, MARKET_SEED, ROUTE_DEX_COVER, ROUTE_INTERNAL_SETTLE,
        RWA_VAULT_SEED, SYSVAR_INSTRUCTIONS_ID, USDY_VAULT_SEED, VAULT_SEED,
    },
    error::ErrorCode,
    instructions::tranche_ops::require_fresh_oracle,
    math::{compute_short_cover_trigger, rwa_to_usd, usd_to_rwa, usdy_shares_to_usd},
    state::{CoverVaults, Market},
};

/// Exact Anchor discriminators (`sha256("global:<name>")[0..8]`) used when introspecting the
/// Solana Instructions Sysvar inside `begin_short_cover`.
const BEGIN_COVER_DISC: [u8; 8] = [86, 195, 180, 225, 45, 249, 185, 97];
const FINALIZE_COVER_DISC: [u8; 8] = [32, 175, 146, 251, 151, 137, 24, 100];

/// One-time setup by the market authority: creates PDA-owned `rwa_vault` (Token or Token-2022)
/// and `usdy_vault` (SPL Token) alongside the `CoverVaults` state PDA so atomic flash covers
/// settle from actual vault token balance changes.
#[derive(Accounts)]
pub struct InitCoverVaults {
    #[account(mut)]
    pub authority: Signer,
    pub market: Account<Market>,
    pub rwa_mint: InterfaceAccount<InterfaceMint>,
    pub usdy_mint: Account<SplMint>,
    #[account(
        init,
        payer = authority,
        seeds = [COVER_VAULTS_SEED, market.address().as_ref()],
        bump
    )]
    pub cover_vaults: Account<CoverVaults>,
    #[account(
        init,
        payer = authority,
        seeds = [RWA_VAULT_SEED, market.address().as_ref()],
        bump,
        token::mint = rwa_mint,
        token::authority = market,
        token::token_program = rwa_token_program
    )]
    pub rwa_vault: InterfaceAccount<InterfaceTokenAccount>,
    #[account(
        init,
        payer = authority,
        seeds = [USDY_VAULT_SEED, market.address().as_ref()],
        bump,
        token::mint = usdy_mint,
        token::authority = market
    )]
    pub usdy_vault: Account<SplTokenAccount>,
    pub rwa_token_program: Interface<TokenInterface>,
    pub token_program: Program<Token>,
    pub system_program: Program<System>,
}

pub fn handle_init_cover_vaults(ctx: &mut Context<InitCoverVaults>) -> Result<()> {
    let authority = *ctx.accounts.authority.address();
    let market_addr = *ctx.accounts.market.address();
    let rwa_mint_addr = *ctx.accounts.rwa_mint.address();
    let rwa_decimals = ctx.accounts.rwa_mint.decimals();
    let usdy_mint_addr = *ctx.accounts.usdy_mint.address();
    let usdy_decimals = ctx.accounts.usdy_mint.decimals();
    let rwa_vault_addr = *ctx.accounts.rwa_vault.address();
    let usdy_vault_addr = *ctx.accounts.usdy_vault.address();

    require!(
        authority == ctx.accounts.market.authority,
        ErrorCode::Unauthorized
    );
    require!(
        rwa_mint_addr == ctx.accounts.market.rwa_mint,
        ErrorCode::InvalidMint
    );
    require!(usdy_decimals == 6, ErrorCode::InvalidMint);

    let cv = &mut ctx.accounts.cover_vaults;
    cv.market = market_addr;
    cv.usdy_mint = usdy_mint_addr;
    cv.rwa_vault = rwa_vault_addr;
    cv.usdy_vault = usdy_vault_addr;
    cv.keeper = Address::default();
    cv.proposed_rwa = 0;
    cv.max_allowed_rwa = 0;
    cv.max_usdy_spend = 0;
    cv.min_out = 0;
    cv.pre_rwa_raw = 0;
    cv.pre_usdy_raw = 0;
    cv.pre_usdc_raw = 0;
    cv.settle_px_e6 = 0;
    cv.fee_bps = 0;
    cv.in_flight = 0;
    cv.bump = ctx.bumps.cover_vaults;
    cv.rwa_decimals = rwa_decimals;
    cv._reserved = [0; 5];

    msg!("Initialized physical RWA & USDY cover vaults for atomic flash rebalancing");
    Ok(())
}

/// First instruction of an atomic flash rebalance transaction:
///   `[begin_short_cover] -> [venue swap (e.g. Jupiter or maker)] -> [finalize_short_cover]`
///
/// Any keeper may propose a cover size and route. The program checks the trigger against current
/// on-chain `Market` state, verifies via Instructions Sysvar introspection that a matching
/// `finalize_short_cover` executes later in the same transaction, snapshots pre-swap vault
/// balances, and transfers up to `max_usdy_spend` from `usdy_vault` to `keeper_usdy`.
/// If the middle swap fails or violates limits, the entire Solana transaction reverts atomically.
#[derive(Accounts)]
pub struct BeginShortCover {
    pub keeper: Signer,
    pub market: Account<Market>,
    #[account(
        mut,
        seeds = [COVER_VAULTS_SEED, market.address().as_ref()],
        bump = cover_vaults.bump
    )]
    pub cover_vaults: Account<CoverVaults>,
    pub rwa_vault: InterfaceAccount<InterfaceTokenAccount>,
    #[account(mut)]
    pub usdy_vault: Account<SplTokenAccount>,
    #[account(seeds = [VAULT_SEED, market.address().as_ref()], bump)]
    pub usdc_vault: Account<SplTokenAccount>,
    #[account(mut, token::authority = keeper)]
    pub keeper_usdy: Account<SplTokenAccount>,
    /// CHECK: Verified strictly against `SYSVAR_INSTRUCTIONS_ID` in handler.
    pub instructions_sysvar: UncheckedAccount,
    pub token_program: Program<Token>,
}

/// Parses a serialized Solana Instructions Sysvar entry at `offset` returning
/// `(program_id, first_three_account_keys, ix_data)`.
fn parse_sysvar_ix(data: &[u8], offset: usize) -> Option<(Address, [Address; 3], &[u8])> {
    if offset + 2 > data.len() {
        return None;
    }
    let num_accts = u16::from_le_bytes([data[offset], data[offset + 1]]) as usize;
    let mut cursor = offset + 2;
    let accts_bytes = num_accts.checked_mul(33)?;
    if cursor + accts_bytes + 34 > data.len() {
        return None;
    }
    let mut keys = [Address::default(); 3];
    for i in 0..num_accts.min(3) {
        let key_start = cursor + i * 33 + 1;
        let mut raw = [0u8; 32];
        raw.copy_from_slice(&data[key_start..key_start + 32]);
        keys[i] = Address::new_from_array(raw);
    }
    cursor += accts_bytes;
    let mut prog_raw = [0u8; 32];
    prog_raw.copy_from_slice(&data[cursor..cursor + 32]);
    let prog = Address::new_from_array(prog_raw);
    cursor += 32;
    let ix_len = u16::from_le_bytes([data[cursor], data[cursor + 1]]) as usize;
    cursor += 2;
    if cursor + ix_len > data.len() {
        return None;
    }
    Some((prog, keys, &data[cursor..cursor + ix_len]))
}

fn verify_paired_finalize(
    sysvar_data: &[u8],
    keeper: &Address,
    market: &Address,
    cover_vaults: &Address,
) -> Result<()> {
    require!(sysvar_data.len() >= 4, ErrorCode::MissingFinalizeCover);
    let num_ixs = u16::from_le_bytes([sysvar_data[0], sysvar_data[1]]) as usize;
    let current_index = u16::from_le_bytes([
        sysvar_data[sysvar_data.len() - 2],
        sysvar_data[sysvar_data.len() - 1],
    ]) as usize;
    require!(
        num_ixs > 1 && current_index < num_ixs && 2 + num_ixs * 2 <= sysvar_data.len(),
        ErrorCode::MissingFinalizeCover
    );

    let offset_of = |idx: usize| -> usize {
        let p = 2 + idx * 2;
        u16::from_le_bytes([sysvar_data[p], sysvar_data[p + 1]]) as usize
    };

    // Ensure `begin_short_cover` is executing as a top-level instruction (no hidden CPI nesting).
    let (cur_prog, _, cur_data) =
        parse_sysvar_ix(sysvar_data, offset_of(current_index)).ok_or(ErrorCode::MissingFinalizeCover)?;
    require!(
        cur_prog == crate::ID && cur_data.len() >= 8 && cur_data[0..8] == BEGIN_COVER_DISC,
        ErrorCode::MissingFinalizeCover
    );

    let mut found_finalize = false;
    for idx in (current_index + 1)..num_ixs {
        let (prog, keys, ix_data) =
            parse_sysvar_ix(sysvar_data, offset_of(idx)).ok_or(ErrorCode::MissingFinalizeCover)?;
        if prog != crate::ID || ix_data.len() < 8 {
            continue;
        }
        let disc = &ix_data[0..8];
        if disc == BEGIN_COVER_DISC {
            return Err(ErrorCode::CoverAlreadyInFlight.into());
        }
        if disc == FINALIZE_COVER_DISC
            && keys[0] == *keeper
            && keys[1] == *market
            && keys[2] == *cover_vaults
        {
            found_finalize = true;
            break;
        }
    }
    require!(found_finalize, ErrorCode::MissingFinalizeCover);
    Ok(())
}

pub fn handle_begin_short_cover(
    ctx: &mut Context<BeginShortCover>,
    proposed_rwa: u64,
    max_usdy_spend: u64,
    min_out: u64,
    route_kind: u8,
) -> Result<()> {
    require!(
        *ctx.accounts.instructions_sysvar.address() == SYSVAR_INSTRUCTIONS_ID,
        ErrorCode::MissingFinalizeCover
    );
    require!(
        route_kind == ROUTE_DEX_COVER || route_kind == ROUTE_INTERNAL_SETTLE,
        ErrorCode::InvalidRiskParams
    );

    let market = &ctx.accounts.market;
    let market_addr = *market.address();
    let keeper_addr = *ctx.accounts.keeper.address();
    let cv_addr = *ctx.accounts.cover_vaults.address();

    require!(market.paused == 0, ErrorCode::MarketPaused);
    require_fresh_oracle(market)?;
    require!(
        ctx.accounts.cover_vaults.market == market_addr,
        ErrorCode::InvalidMint
    );
    require!(
        ctx.accounts.cover_vaults.in_flight == 0,
        ErrorCode::CoverAlreadyInFlight
    );
    require!(
        *ctx.accounts.rwa_vault.address() == ctx.accounts.cover_vaults.rwa_vault,
        ErrorCode::InvalidMint
    );
    require!(
        *ctx.accounts.usdy_vault.address() == ctx.accounts.cover_vaults.usdy_vault,
        ErrorCode::InvalidMint
    );
    require!(
        *ctx.accounts.keeper_usdy.mint() == ctx.accounts.cover_vaults.usdy_mint,
        ErrorCode::InvalidMint
    );

    // Verify trigger against CURRENT on-chain state (rejects stale or already-covered races!).
    let trigger = compute_short_cover_trigger(market)?.ok_or(ErrorCode::RebalanceNotNeeded)?;
    if route_kind == ROUTE_INTERNAL_SETTLE {
        require!(trigger.internal_allowed, ErrorCode::OracleDexDivergence);
    }

    require!(
        proposed_rwa > 0 && proposed_rwa <= trigger.max_rwa_to_cover,
        ErrorCode::InvalidAmount
    );
    require!(min_out > 0, ErrorCode::InvalidAmount);
    require!(
        max_usdy_spend > 0
            && max_usdy_spend <= ctx.accounts.usdy_vault.amount()
            && max_usdy_spend <= market.short_usdy_shares,
        ErrorCode::InsufficientLiquidity
    );

    // Verify paired `finalize_short_cover` in the same transaction via Instructions Sysvar.
    {
        let sysvar_data = ctx.accounts.instructions_sysvar.try_borrow()?;
        verify_paired_finalize(&sysvar_data, &keeper_addr, &market_addr, &cv_addr)?;
    }

    let pre_rwa_raw = ctx.accounts.rwa_vault.amount();
    let pre_usdy_raw = ctx.accounts.usdy_vault.amount();
    let pre_usdc_raw = ctx.accounts.usdc_vault.amount();
    let rwa_mint = market.rwa_mint;
    let bump = [market.bump];

    let cv = &mut ctx.accounts.cover_vaults;
    cv.keeper = keeper_addr;
    cv.proposed_rwa = proposed_rwa;
    cv.max_allowed_rwa = trigger.max_rwa_to_cover;
    cv.max_usdy_spend = max_usdy_spend;
    cv.min_out = min_out;
    cv.pre_rwa_raw = pre_rwa_raw;
    cv.pre_usdy_raw = pre_usdy_raw;
    cv.pre_usdc_raw = pre_usdc_raw;
    cv.settle_px_e6 = trigger.settle_px_e6;
    cv.fee_bps = trigger.fee_bps;
    cv.in_flight = route_kind + 1;

    // Release up to `max_usdy_spend` from the Short Pool's physical USDY vault for the swap.
    ctx.accounts.token_program.transfer(
        &mut ctx.accounts.usdy_vault,
        &mut ctx.accounts.keeper_usdy,
        &ctx.accounts.market,
        &[&[MARKET_SEED, rwa_mint.as_ref(), &bump]],
        max_usdy_spend,
    )?;

    msg!("Begin atomic short cover: released USDY budget and snapshotted vault balances");
    Ok(())
}

/// Final instruction of an atomic flash rebalance transaction:
/// reads actual post-swap balances of `rwa_vault`, `usdy_vault`, and `usdc_vault`, verifies
/// `min_out`, `max_usdy_spend`, and protocol execution-price bounds, and settles `Market` debt
/// and collateral strictly from actual token balance deltas.
#[derive(Accounts)]
pub struct FinalizeShortCover {
    pub keeper: Signer,
    #[account(mut)]
    pub market: Account<Market>,
    #[account(
        mut,
        seeds = [COVER_VAULTS_SEED, market.address().as_ref()],
        bump = cover_vaults.bump
    )]
    pub cover_vaults: Account<CoverVaults>,
    pub rwa_vault: InterfaceAccount<InterfaceTokenAccount>,
    pub usdy_vault: Account<SplTokenAccount>,
    #[account(seeds = [VAULT_SEED, market.address().as_ref()], bump)]
    pub usdc_vault: Account<SplTokenAccount>,
}

fn raw_rwa_to_e6(raw: u64, decimals: u8) -> Result<u64> {
    if decimals >= 6 {
        let pow = decimals - 6;
        let scale = 10u64.checked_pow(pow as u32).ok_or(ErrorCode::MathOverflow)?;
        Ok(raw / scale)
    } else {
        let pow = 6 - decimals;
        let scale = 10u64.checked_pow(pow as u32).ok_or(ErrorCode::MathOverflow)?;
        raw.checked_mul(scale).ok_or_else(|| Error::from(ErrorCode::MathOverflow))
    }
}

pub fn handle_finalize_short_cover(ctx: &mut Context<FinalizeShortCover>) -> Result<()> {
    let market_addr = *ctx.accounts.market.address();
    let keeper_addr = *ctx.accounts.keeper.address();

    let cv = &mut ctx.accounts.cover_vaults;
    require!(cv.market == market_addr, ErrorCode::InvalidMint);
    require!(cv.in_flight != 0, ErrorCode::RebalanceNotNeeded);
    require!(cv.keeper == keeper_addr, ErrorCode::Unauthorized);
    require!(
        *ctx.accounts.rwa_vault.address() == cv.rwa_vault,
        ErrorCode::InvalidMint
    );
    require!(
        *ctx.accounts.usdy_vault.address() == cv.usdy_vault,
        ErrorCode::InvalidMint
    );

    let post_rwa_raw = ctx.accounts.rwa_vault.amount();
    let post_usdy_raw = ctx.accounts.usdy_vault.amount();
    let post_usdc_raw = ctx.accounts.usdc_vault.amount();

    require!(post_usdy_raw <= cv.pre_usdy_raw, ErrorCode::InvalidAmount);
    let actual_usdy_spent = cv.pre_usdy_raw - post_usdy_raw;
    require!(actual_usdy_spent > 0, ErrorCode::InvalidAmount);
    require!(
        actual_usdy_spent <= cv.max_usdy_spend,
        ErrorCode::SlippageExceeded
    );

    let market = &mut ctx.accounts.market;
    require!(
        actual_usdy_spent <= market.short_usdy_shares,
        ErrorCode::InsufficientLiquidity
    );

    let actual_spend_usd = usdy_shares_to_usd(actual_usdy_spent, market.usdy_price_e6)?;

    if cv.in_flight == ROUTE_DEX_COVER + 1 {
        require!(post_rwa_raw > cv.pre_rwa_raw, ErrorCode::SlippageExceeded);
        let rwa_delta_raw = post_rwa_raw - cv.pre_rwa_raw;
        let actual_rwa_e6 = raw_rwa_to_e6(rwa_delta_raw, cv.rwa_decimals)?;

        require!(actual_rwa_e6 >= cv.min_out, ErrorCode::SlippageExceeded);
        // Allow up to 5% positive DEX slippage above `max_allowed_rwa` (still capped at actual debt)
        // so favorable exact-in Jupiter fills never revert while keeping vault-to-book accounting 1:1.
        let max_with_pos_slip = cv
            .max_allowed_rwa
            .saturating_add(cv.max_allowed_rwa / 20)
            .min(market.short_rwa_debt)
            .min(market.long_rwa_lent);
        require!(
            actual_rwa_e6 > 0
                && actual_rwa_e6 <= max_with_pos_slip
                && actual_rwa_e6 <= market.short_rwa_debt
                && actual_rwa_e6 <= market.long_rwa_lent,
            ErrorCode::InvalidAmount
        );

        // Protocol-level price sanity guard so no keeper can drain USDY for dust RWA.
        let ref_px = if market.dex_quote_live == 1 {
            market.oracle_price_e6.max(market.dex_price_e6)
        } else {
            market.oracle_price_e6
        };
        let max_slip_bps = market
            .dex_impact_bps
            .max(200)
            .saturating_add(market.usdy_swap_slip_bps as u64)
            .saturating_add(300)
            .min(1_500);
        let fair_usd = rwa_to_usd(actual_rwa_e6, ref_px)? as u128;
        let max_fair_spend = u64::try_from(
            fair_usd
                .checked_mul((BPS_SCALE + max_slip_bps) as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        require!(actual_spend_usd <= max_fair_spend, ErrorCode::SlippageExceeded);

        // Reduce stock debt strictly by shares actually returned to `rwa_vault`.
        market.short_rwa_debt -= actual_rwa_e6;
        market.long_rwa_lent -= actual_rwa_e6;
        market.long_rwa_spot = market
            .long_rwa_spot
            .checked_add(actual_rwa_e6)
            .ok_or(ErrorCode::MathOverflow)?;
        market.short_usdy_shares -= actual_usdy_spent;
        market.rebalance_count = market
            .rebalance_count
            .checked_add(1)
            .ok_or(ErrorCode::MathOverflow)?;

        msg!("Finalized atomic DEX short cover from actual vault balance deltas");
    } else if cv.in_flight == ROUTE_INTERNAL_SETTLE + 1 {
        require!(post_usdc_raw > cv.pre_usdc_raw, ErrorCode::SlippageExceeded);
        let actual_usdc_in = post_usdc_raw - cv.pre_usdc_raw;
        require!(actual_usdc_in >= cv.min_out, ErrorCode::SlippageExceeded);

        // Debt reduction is bounded by the actual USDC compensation delivered to `usdc_vault`
        // (principal + Long Pool impact fee at conservative settle price).
        let denom = (BPS_SCALE as u128)
            .checked_add(cv.fee_bps as u128)
            .ok_or(ErrorCode::MathOverflow)?;
        let principal_usd = u64::try_from(
            (actual_usdc_in as u128)
                .checked_mul(BPS_SCALE as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / denom,
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        let fee_to_long = actual_usdc_in.saturating_sub(principal_usd);
        let rwa_debt_repaid = usd_to_rwa(principal_usd, cv.settle_px_e6)?
            .min(cv.proposed_rwa)
            .min(cv.max_allowed_rwa)
            .min(market.short_rwa_debt)
            .min(market.long_rwa_lent);
        require!(rwa_debt_repaid > 0, ErrorCode::SlippageExceeded);

        let min_principal = rwa_to_usd(rwa_debt_repaid, cv.settle_px_e6)? as u128;
        let min_comp = u64::try_from(
            min_principal
                .checked_mul(denom)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        require!(actual_usdc_in >= min_comp, ErrorCode::SlippageExceeded);

        // Guard USDY -> USDC conversion slippage against excessive value extraction.
        let max_usdy_usd = u64::try_from(
            (actual_usdc_in as u128)
                .checked_mul((BPS_SCALE + (market.usdy_swap_slip_bps as u64) + 150) as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (BPS_SCALE as u128),
        )
        .map_err(|_| Error::from(ErrorCode::MathOverflow))?;
        require!(actual_spend_usd <= max_usdy_usd, ErrorCode::SlippageExceeded);

        market.short_rwa_debt -= rwa_debt_repaid;
        market.long_rwa_lent -= rwa_debt_repaid;
        market.long_usdc_buffer = market
            .long_usdc_buffer
            .checked_add(actual_usdc_in)
            .ok_or(ErrorCode::MathOverflow)?;
        market.accrued_carry_usdc = market
            .accrued_carry_usdc
            .checked_add(fee_to_long)
            .ok_or(ErrorCode::MathOverflow)?;
        market.short_usdy_shares -= actual_usdy_spent;
        market.internal_settle_count = market
            .internal_settle_count
            .checked_add(1)
            .ok_or(ErrorCode::MathOverflow)?;
        market.rebalance_count = market
            .rebalance_count
            .checked_add(1)
            .ok_or(ErrorCode::MathOverflow)?;

        msg!("Finalized atomic internal USDC settlement: compensation delivered to Long Pool vault");
    } else {
        return Err(ErrorCode::InvalidRiskParams.into());
    }

    // Clear transient in-flight state.
    cv.keeper = Address::default();
    cv.proposed_rwa = 0;
    cv.max_allowed_rwa = 0;
    cv.max_usdy_spend = 0;
    cv.min_out = 0;
    cv.pre_rwa_raw = 0;
    cv.pre_usdy_raw = 0;
    cv.pre_usdc_raw = 0;
    cv.settle_px_e6 = 0;
    cv.fee_bps = 0;
    cv.in_flight = 0;

    Ok(())
}
