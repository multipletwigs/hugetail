use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    #[msg("Unauthorized signer for this operation")]
    Unauthorized,
    #[msg("Amount must be greater than zero")]
    InvalidAmount,
    #[msg("Oracle price must be greater than zero")]
    InvalidPrice,
    #[msg("Oracle price is stale")]
    StaleOracle,
    #[msg("Oracle vs live DEX price divergence exceeds safety guard")]
    OracleDexDivergence,
    #[msg("Arithmetic overflow or underflow")]
    MathOverflow,
    #[msg("Insufficient collateral or pool solvency violated")]
    InsufficientCollateral,
    #[msg("Insufficient liquidity in vault or swap desk")]
    InsufficientLiquidity,
    #[msg("Short borrow capacity cap exceeded")]
    ShortBorrowCapExceeded,
    #[msg("Pool collateral ratio is already inside the neutral band")]
    RebalanceNotNeeded,
    #[msg("Invalid risk parameter configuration")]
    InvalidRiskParams,
    #[msg("Tranche supply is zero")]
    ZeroSupply,
    #[msg("Market is paused")]
    MarketPaused,
    #[msg("Single deposit exceeds per-transaction liquidity cap")]
    DepositCapExceeded,
    #[msg("Pool TVL or short debt cap exceeded for current on-chain DEX depth")]
    PoolCapExceeded,
    #[msg("Unknown tranche")]
    InvalidTranche,
    #[msg("Account does not match the market's mint or vault")]
    InvalidMint,
    #[msg("Trading is already enabled for this market")]
    TradingAlreadyEnabled,
    #[msg("Output is below the minimum the user accepted")]
    SlippageExceeded,
    #[msg("Account is not this program's ProgramData")]
    InvalidProgramData,
    #[msg("Atomic cover begin must be paired with finalize_short_cover in the same transaction")]
    MissingFinalizeCover,
    #[msg("An atomic short cover is already in flight for this market")]
    CoverAlreadyInFlight,
    #[msg("Deposit exceeds the remaining Leveraged Earn capacity for this market")]
    EarnCapacityExceeded,
}
