use anchor_lang::prelude::*;
use anchor_spl::token_interface::Mint;

use crate::state::MintSnapshot;

#[derive(Accounts)]
pub struct SnapshotMint {
    #[account(mut)]
    pub payer: Signer,
    pub mint: InterfaceAccount<Mint>,
    #[account(init, payer = payer)]
    pub snapshot: Account<MintSnapshot>,
    pub system_program: Program<System>,
}
