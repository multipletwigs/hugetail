pub mod constants;
pub mod error;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;

pub use instructions::*;

declare_id!("BLGcTdmPChJLQ3H4J2Jr2LALX8xXA574MruYmhAx7hRG");

#[program]
pub mod hugetail_counter {
    use super::*;

    pub fn initialize(ctx: &mut Context<Initialize>) -> Result<()> {
        initialize::handler(ctx)
    }
}
