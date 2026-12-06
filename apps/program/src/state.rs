use anchor_lang::prelude::*;

#[account]
pub struct Counter {
    pub count: u64,
    pub authority: Address,
}

#[account]
pub struct MintSnapshot {
    pub mint: Address,
    pub raw_supply: u64,
}
