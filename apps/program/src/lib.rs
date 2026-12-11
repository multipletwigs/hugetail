pub mod constants;
pub mod error;
pub mod instructions;
pub mod math;
pub mod state;

use anchor_lang::prelude::*;

pub use instructions::*;

declare_id!("huge49Pf3QDGoAtrGmhJzonx1UFggq6JTjMbgCFx4NH");

#[program]
pub mod hugetail {
    use super::*;

    /// Upgrade authority only: names the admin who may create markets.
    pub fn initialize_config(ctx: &mut Context<InitializeConfig>, admin: Address) -> Result<()> {
        config::initialize_config(ctx, admin)
    }

    pub fn set_admin(ctx: &mut Context<SetAdmin>, new_admin: Address) -> Result<()> {
        config::set_admin(ctx, new_admin)
    }

    /// Admin only: creates the market for one RWA mint.
    pub fn initialize_market(
        ctx: &mut Context<InitializeMarket>,
        args: InitializeMarketArgs,
    ) -> Result<()> {
        initialize_market::handle_initialize_market(ctx, args)
    }

    pub fn publish_price(
        ctx: &mut Context<PublishPrice>,
        price_e6: u64,
        usdy_price_e6: u64,
        dex_price_e6: u64,
        dex_impact_bps: u64,
        dex_quote_live: bool,
        usdy_swap_slip_bps: u8,
        timestamp: i64,
    ) -> Result<()> {
        publish_price::handle_publish_price(
            ctx,
            price_e6,
            usdy_price_e6,
            dex_price_e6,
            dex_impact_bps,
            dex_quote_live,
            usdy_swap_slip_bps,
            timestamp,
        )
    }

    pub fn update_caps(
        ctx: &mut Context<PublishPrice>,
        max_long_tvl_usd: u64,
        max_short_debt_usd: u64,
        max_single_deposit_usd: u64,
    ) -> Result<()> {
        publish_price::handle_update_caps(
            ctx,
            max_long_tvl_usd,
            max_short_debt_usd,
            max_single_deposit_usd,
        )
    }

    pub fn mint_senior(ctx: &mut Context<MarketUserAction>, rwa_amount: u64) -> Result<()> {
        tranche_ops::mint_senior(ctx, rwa_amount)
    }

    pub fn redeem_senior(ctx: &mut Context<MarketUserAction>, senior_amount: u64) -> Result<()> {
        tranche_ops::redeem_senior(ctx, senior_amount)
    }

    pub fn mint_long(ctx: &mut Context<MarketUserAction>, rwa_amount: u64) -> Result<()> {
        tranche_ops::mint_long(ctx, rwa_amount)
    }

    pub fn redeem_long(ctx: &mut Context<MarketUserAction>, shares: u64) -> Result<()> {
        tranche_ops::redeem_long(ctx, shares)
    }

    pub fn open_short(ctx: &mut Context<MarketUserAction>, usdc_margin: u64) -> Result<()> {
        tranche_ops::open_short(ctx, usdc_margin)
    }

    pub fn close_short(ctx: &mut Context<MarketUserAction>, shares: u64) -> Result<()> {
        tranche_ops::close_short(ctx, shares)
    }

    pub fn deposit_mezz(ctx: &mut Context<MarketUserAction>, usdc_amount: u64) -> Result<()> {
        tranche_ops::deposit_mezz(ctx, usdc_amount)
    }

    pub fn withdraw_mezz(ctx: &mut Context<MarketUserAction>, mezz_shares: u64) -> Result<()> {
        tranche_ops::withdraw_mezz(ctx, mezz_shares)
    }

    /// Creates the market's USDC vault and tranche share mints so users can `buy` and `sell`.
    pub fn enable_trading(ctx: &mut Context<EnableTrading>) -> Result<()> {
        trade::enable_trading(ctx)
    }

    /// Pay USDC, receive tranche shares (0 long, 1 short, 2 senior, 3 mezzanine).
    pub fn buy(
        ctx: &mut Context<Trade>,
        tranche: u8,
        usdc_amount: u64,
        min_shares_out: u64,
    ) -> Result<()> {
        trade::buy(ctx, tranche, usdc_amount, min_shares_out)
    }

    /// Burn tranche shares, receive USDC.
    pub fn sell(
        ctx: &mut Context<Trade>,
        tranche: u8,
        shares: u64,
        min_usdc_out: u64,
    ) -> Result<()> {
        trade::sell(ctx, tranche, shares, min_usdc_out)
    }

    pub fn rebalance_long(ctx: &mut Context<RebalanceMarket>) -> Result<()> {
        rebalance::rebalance_long(ctx)
    }

    pub fn rebalance_short(
        ctx: &mut Context<RebalanceMarket>,
        prefer_internal: bool,
    ) -> Result<()> {
        rebalance::rebalance_short(ctx, prefer_internal)
    }

    pub fn accrue_carry(ctx: &mut Context<RebalanceMarket>) -> Result<()> {
        rebalance::accrue_carry(ctx)
    }
}
