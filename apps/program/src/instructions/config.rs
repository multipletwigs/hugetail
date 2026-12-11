use anchor_lang::prelude::*;

use crate::{
    constants::{BPF_LOADER_UPGRADEABLE, CONFIG_SEED},
    error::ErrorCode,
    state::Config,
};

/// Creates the program-wide config naming the admin who may create markets. Only the program's
/// upgrade authority can call it, so the config cannot be claimed by anyone else first.
#[derive(Accounts)]
pub struct InitializeConfig {
    #[account(mut)]
    pub upgrade_authority: Signer,
    /// CHECK: verified in the handler to be this program's ProgramData account.
    pub program_data: UncheckedAccount,
    #[account(init, payer = upgrade_authority, seeds = [CONFIG_SEED], bump)]
    pub config: Account<Config>,
    pub system_program: Program<System>,
}

pub fn initialize_config(ctx: &mut Context<InitializeConfig>, admin: Address) -> Result<()> {
    require!(
        upgrade_authority_of(&ctx.accounts.program_data)? == *ctx.accounts.upgrade_authority.address(),
        ErrorCode::Unauthorized
    );
    let config = &mut ctx.accounts.config;
    config.admin = admin;
    config.bump = ctx.bumps.config;
    msg!("Config initialized");
    Ok(())
}

/// Hands the admin role to another key.
#[derive(Accounts)]
pub struct SetAdmin {
    pub admin: Signer,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<Config>,
}

pub fn set_admin(ctx: &mut Context<SetAdmin>, new_admin: Address) -> Result<()> {
    require!(
        ctx.accounts.config.admin == *ctx.accounts.admin.address(),
        ErrorCode::Unauthorized
    );
    ctx.accounts.config.admin = new_admin;
    msg!("Admin changed");
    Ok(())
}

/// The upgrade authority recorded in this program's ProgramData account. Its layout (from the
/// upgradeable loader) is a u32 tag of 3, the deploy slot (u64), then an `Option<Address>`.
fn upgrade_authority_of(program_data: &UncheckedAccount) -> Result<Address> {
    let (expected, _) = find_program_address(&[crate::ID.as_ref()], &BPF_LOADER_UPGRADEABLE);
    require!(
        *program_data.address() == expected && program_data.owned_by(&BPF_LOADER_UPGRADEABLE),
        ErrorCode::InvalidProgramData
    );
    let data = program_data.try_borrow()?;
    require!(
        data.len() >= 45 && data[0..4] == 3u32.to_le_bytes(),
        ErrorCode::InvalidProgramData
    );
    // An immutable program (no authority) has nobody who may create the config.
    require!(data[12] == 1, ErrorCode::Unauthorized);
    let mut authority = [0u8; 32];
    authority.copy_from_slice(&data[13..45]);
    Ok(Address::new_from_array(authority))
}
