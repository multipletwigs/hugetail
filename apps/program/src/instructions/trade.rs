use anchor_lang::prelude::*;
use anchor_spl::{
    mint::{self, Mint},
    token::{self, TokenAccount, TokenCpiExt},
};

use crate::{
    constants::{
        LONG_MINT_SEED, MARKET_SEED, MEZZ_MINT_SEED, SENIOR_MINT_SEED, SHARE_DECIMALS,
        SHORT_MINT_SEED, VAULT_SEED,
    },
    error::ErrorCode,
    instructions::tranche_ops::{
        apply_close_short, apply_deposit_mezz, apply_mint_long, apply_mint_senior,
        apply_open_short, apply_redeem_long, apply_redeem_senior, apply_withdraw_mezz,
    },
    math::{rwa_to_usd, usd_to_rwa},
    state::Market,
};

pub const TRANCHE_LONG: u8 = 0;
pub const TRANCHE_SHORT: u8 = 1;
pub const TRANCHE_SENIOR: u8 = 2;
pub const TRANCHE_MEZZ: u8 = 3;

/// One-time setup by the market authority: creates the USDC vault and the four tranche share
/// mints, all owned by the market PDA, and points the market at them.
#[derive(Accounts)]
pub struct EnableTrading {
    #[account(mut)]
    pub authority: Signer,
    #[account(mut)]
    pub market: Account<Market>,
    pub usdc_mint: Account<Mint>,
    #[account(
        init,
        payer = authority,
        seeds = [VAULT_SEED, market.address().as_ref()],
        bump,
        token::mint = usdc_mint,
        token::authority = market
    )]
    pub usdc_vault: Account<TokenAccount>,
    #[account(
        init,
        payer = authority,
        seeds = [LONG_MINT_SEED, market.address().as_ref()],
        bump,
        mint::decimals = SHARE_DECIMALS,
        mint::authority = market
    )]
    pub long_mint: Account<Mint>,
    #[account(
        init,
        payer = authority,
        seeds = [SHORT_MINT_SEED, market.address().as_ref()],
        bump,
        mint::decimals = SHARE_DECIMALS,
        mint::authority = market
    )]
    pub short_mint: Account<Mint>,
    #[account(
        init,
        payer = authority,
        seeds = [SENIOR_MINT_SEED, market.address().as_ref()],
        bump,
        mint::decimals = SHARE_DECIMALS,
        mint::authority = market
    )]
    pub senior_mint: Account<Mint>,
    #[account(
        init,
        payer = authority,
        seeds = [MEZZ_MINT_SEED, market.address().as_ref()],
        bump,
        mint::decimals = SHARE_DECIMALS,
        mint::authority = market
    )]
    pub mezz_mint: Account<Mint>,
    pub token_program: Program<Token>,
    pub system_program: Program<System>,
}

pub fn enable_trading(ctx: &mut Context<EnableTrading>) -> Result<()> {
    let authority = *ctx.accounts.authority.address();
    let usdc_mint = *ctx.accounts.usdc_mint.address();
    let usdc_decimals = ctx.accounts.usdc_mint.decimals();
    let long_mint = *ctx.accounts.long_mint.address();
    let short_mint = *ctx.accounts.short_mint.address();
    let senior_mint = *ctx.accounts.senior_mint.address();
    let mezz_mint = *ctx.accounts.mezz_mint.address();

    let market = &mut ctx.accounts.market;
    require!(authority == market.authority, ErrorCode::Unauthorized);
    require!(
        market.mezz_mint == Address::default(),
        ErrorCode::TradingAlreadyEnabled
    );
    require!(usdc_decimals == SHARE_DECIMALS, ErrorCode::InvalidMint);

    market.usdc_mint = usdc_mint;
    market.long_mint = long_mint;
    market.short_mint = short_mint;
    market.senior_mint = senior_mint;
    market.mezz_mint = mezz_mint;

    msg!("Trading enabled: USDC vault and tranche mints created");
    Ok(())
}

/// A user swap between USDC and one tranche's shares. The vault and mints are checked against
/// the market: the vault by its PDA seeds, the tranche mint by the address stored on the market.
#[derive(Accounts)]
pub struct Trade {
    pub user: Signer,
    #[account(mut)]
    pub market: Account<Market>,
    #[account(mut, seeds = [VAULT_SEED, market.address().as_ref()], bump)]
    pub usdc_vault: Account<TokenAccount>,
    #[account(mut, token::authority = user)]
    pub user_usdc: Account<TokenAccount>,
    #[account(mut)]
    pub tranche_mint: Account<Mint>,
    #[account(mut, token::mint = tranche_mint, token::authority = user)]
    pub user_shares: Account<TokenAccount>,
    pub token_program: Program<Token>,
}

fn tranche_mint_of(market: &Market, tranche: u8) -> Result<Address> {
    Ok(match tranche {
        TRANCHE_LONG => market.long_mint,
        TRANCHE_SHORT => market.short_mint,
        TRANCHE_SENIOR => market.senior_mint,
        TRANCHE_MEZZ => market.mezz_mint,
        _ => return Err(ErrorCode::InvalidTranche.into()),
    })
}

fn check_accounts(ctx: &Context<Trade>, tranche: u8) -> Result<()> {
    let market = &ctx.accounts.market;
    require!(
        market.mezz_mint != Address::default(),
        ErrorCode::InvalidMint
    );
    require!(
        *ctx.accounts.tranche_mint.address() == tranche_mint_of(market, tranche)?,
        ErrorCode::InvalidMint
    );
    require!(
        *ctx.accounts.user_usdc.mint() == market.usdc_mint,
        ErrorCode::InvalidMint
    );
    Ok(())
}

pub fn buy(
    ctx: &mut Context<Trade>,
    tranche: u8,
    usdc_amount: u64,
    min_shares_out: u64,
) -> Result<()> {
    check_accounts(ctx, tranche)?;

    let market = &mut ctx.accounts.market;
    // Long and Senior hold the RWA: the desk converts the user's USDC at the oracle price.
    let shares_out = match tranche {
        TRANCHE_LONG => {
            let rwa = usd_to_rwa(usdc_amount, market.oracle_price_e6)?;
            apply_mint_long(market, rwa)?
        }
        TRANCHE_SENIOR => {
            let rwa = usd_to_rwa(usdc_amount, market.oracle_price_e6)?;
            apply_mint_senior(market, rwa)?
        }
        TRANCHE_SHORT => apply_open_short(market, usdc_amount)?,
        _ => apply_deposit_mezz(market, usdc_amount)?,
    };
    require!(shares_out >= min_shares_out, ErrorCode::SlippageExceeded);
    let rwa_mint = market.rwa_mint;
    let bump = [market.bump];

    ctx.accounts.token_program.transfer(
        &mut ctx.accounts.user_usdc,
        &mut ctx.accounts.usdc_vault,
        &ctx.accounts.user,
        &[],
        usdc_amount,
    )?;
    ctx.accounts.token_program.mint_to(
        &mut ctx.accounts.tranche_mint,
        &mut ctx.accounts.user_shares,
        &ctx.accounts.market,
        &[&[MARKET_SEED, rwa_mint.as_ref(), &bump]],
        shares_out,
    )?;
    Ok(())
}

pub fn sell(ctx: &mut Context<Trade>, tranche: u8, shares: u64, min_usdc_out: u64) -> Result<()> {
    check_accounts(ctx, tranche)?;

    let market = &mut ctx.accounts.market;
    let usdc_out = match tranche {
        TRANCHE_LONG => {
            let rwa = apply_redeem_long(market, shares)?;
            rwa_to_usd(rwa, market.oracle_price_e6)?
        }
        TRANCHE_SENIOR => apply_redeem_senior(market, shares)?,
        TRANCHE_SHORT => apply_close_short(market, shares)?,
        _ => apply_withdraw_mezz(market, shares)?,
    };
    require!(usdc_out >= min_usdc_out, ErrorCode::SlippageExceeded);
    require!(
        usdc_out <= ctx.accounts.usdc_vault.amount(),
        ErrorCode::InsufficientLiquidity
    );
    let rwa_mint = market.rwa_mint;
    let bump = [market.bump];

    ctx.accounts.token_program.burn(
        &mut ctx.accounts.user_shares,
        &mut ctx.accounts.tranche_mint,
        &ctx.accounts.user,
        &[],
        shares,
    )?;
    ctx.accounts.token_program.transfer(
        &mut ctx.accounts.usdc_vault,
        &mut ctx.accounts.user_usdc,
        &ctx.accounts.market,
        &[&[MARKET_SEED, rwa_mint.as_ref(), &bump]],
        usdc_out,
    )?;
    Ok(())
}
