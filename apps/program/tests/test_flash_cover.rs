mod common;

use {
    anchor_lang::{
        accounts::Account, bytemuck, programs::System,
        solana_program::instruction::{AccountMeta, Instruction},
        Address, Id, InstructionData, Space, ToAccountMetas,
    },
    anchor_v2_testing::{
        litesvm::LiteSVM, Keypair, Message, Signer, VersionedMessage, VersionedTransaction,
    },
    hugetail::{
        constants::{
            COVER_VAULTS_SEED, LONG_MINT_SEED, MARKET_SEED, MEZZ_MINT_SEED, PRICE_SCALE,
            ROUTE_DEX_COVER, ROUTE_INTERNAL_SETTLE, RWA_VAULT_SEED, SENIOR_MINT_SEED,
            SHORT_MINT_SEED, SYSVAR_INSTRUCTIONS_ID, USDY_VAULT_SEED, VAULT_SEED,
        },
        instructions::InitializeMarketArgs,
        math::{
            compute_short_cover_trigger, short_junior_leverage_bps, short_junior_nav_e6,
            mezz_nav_e6,
        },
        state::Market,
    },
    solana_account::Account as SolanaAccount,
};

fn set_clock_ts(svm: &mut LiteSVM, unix_timestamp: i64) {
    let clock_id = "SysvarC1ock11111111111111111111111111111111"
        .parse::<Address>()
        .unwrap();
    let mut acct = svm.get_account(&clock_id).expect("Clock sysvar");
    let slot = ((unix_timestamp.saturating_sub(1_700_000_000).max(0) as u64) * 5) / 2 + 1;
    acct.data[0..8].copy_from_slice(&slot.to_le_bytes());
    acct.data[32..40].copy_from_slice(&unix_timestamp.to_le_bytes());
    svm.set_account(clock_id, acct).unwrap();
}

fn create_token_account(
    svm: &mut LiteSVM,
    token_program: Address,
    mint: Address,
    owner: Address,
    amount: u64,
) -> Address {
    let acct = Keypair::new().pubkey();
    let mut data = vec![0u8; 165];
    data[0..32].copy_from_slice(mint.as_ref());
    data[32..64].copy_from_slice(owner.as_ref());
    data[64..72].copy_from_slice(&amount.to_le_bytes());
    data[108] = 1; // Initialized
    svm.set_account(
        acct,
        SolanaAccount {
            lamports: 2_039_280,
            data,
            owner: token_program,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    acct
}

fn token_balance(svm: &LiteSVM, acct: &Address) -> u64 {
    let a = svm.get_account(acct).expect("token account");
    u64::from_le_bytes(a.data[64..72].try_into().unwrap())
}

fn spl_transfer_ix(from: Address, to: Address, authority: Address, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: common::TOKEN_PROGRAM,
        accounts: vec![
            AccountMeta::new(from, false),
            AccountMeta::new(to, false),
            AccountMeta::new_readonly(authority, true),
        ],
        data,
    }
}

fn token2022_transfer_checked_ix(
    from: Address,
    mint: Address,
    to: Address,
    authority: Address,
    amount: u64,
    decimals: u8,
) -> Instruction {
    let mut data = vec![12u8];
    data.extend_from_slice(&amount.to_le_bytes());
    data.push(decimals);
    Instruction {
        program_id: common::TOKEN_2022_PROGRAM,
        accounts: vec![
            AccountMeta::new(from, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new(to, false),
            AccountMeta::new_readonly(authority, true),
        ],
        data,
    }
}

fn send_tx(
    svm: &mut LiteSVM,
    payer: &Keypair,
    signers: &[&Keypair],
    ixs: &[Instruction],
) -> anchor_v2_testing::litesvm::types::TransactionResult {
    let blockhash = svm.latest_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&payer.pubkey()), &blockhash);
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
    svm.send_transaction(tx)
}

fn decode_market(data: &[u8]) -> Market {
    assert_eq!(data.len(), <Account<Market> as Space>::INIT_SPACE);
    *bytemuck::from_bytes::<Market>(&data[8..])
}

#[test]
fn test_atomic_flash_cover_dex_internal_outage_and_keeper_race() {
    let program_id = hugetail::id();
    let admin = Keypair::new();
    let keeper_a = Keypair::new();
    let keeper_b = Keypair::new();
    let maker = Keypair::new();

    let mut svm = common::deploy_with_admin(&admin);
    for kp in [&keeper_a, &keeper_b, &maker] {
        svm.airdrop(&kp.pubkey(), 2_000_000_000).unwrap();
    }

    // Real 8-decimal Token-2022 RWA mint (matching AAPLx), 6-decimal SPL USDY & USDC mints.
    let rwa_mint = common::create_mint(&mut svm, common::TOKEN_2022_PROGRAM, 8);
    let usdy_mint = common::create_mint(&mut svm, common::TOKEN_PROGRAM, 6);
    let usdc_mint = common::create_mint(&mut svm, common::TOKEN_PROGRAM, 6);

    let (market_pda, _) =
        Address::find_program_address(&[MARKET_SEED, rwa_mint.as_ref()], &program_id);
    let (usdc_vault, _) =
        Address::find_program_address(&[VAULT_SEED, market_pda.as_ref()], &program_id);
    let (long_mint, _) =
        Address::find_program_address(&[LONG_MINT_SEED, market_pda.as_ref()], &program_id);
    let (short_mint, _) =
        Address::find_program_address(&[SHORT_MINT_SEED, market_pda.as_ref()], &program_id);
    let (senior_mint, _) =
        Address::find_program_address(&[SENIOR_MINT_SEED, market_pda.as_ref()], &program_id);
    let (mezz_mint, _) =
        Address::find_program_address(&[MEZZ_MINT_SEED, market_pda.as_ref()], &program_id);
    let (cover_vaults, _) =
        Address::find_program_address(&[COVER_VAULTS_SEED, market_pda.as_ref()], &program_id);
    let (rwa_vault, _) =
        Address::find_program_address(&[RWA_VAULT_SEED, market_pda.as_ref()], &program_id);
    let (usdy_vault, _) =
        Address::find_program_address(&[USDY_VAULT_SEED, market_pda.as_ref()], &program_id);

    let mut ts = 1_700_000_000i64;
    set_clock_ts(&mut svm, ts);

    // 1. Initialize market @ $100 RWA, $1.15 USDY:
    //    Long: 100 RWA ($10k), $6,666.67 Senior (150% CR)
    //    Short: 32 RWA lent ($3,200 debt), $2,400 cushion ($800 Leveraged Earn + $1,600 Short Jr -> 2.00x lev)
    let usdy_px = 1_150_000u64;
    let init_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::InitializeMarket {
            args: InitializeMarketArgs {
                keeper: keeper_a.pubkey(),
                usdc_mint,
                senior_mint: System::id(),
                long_mint: System::id(),
                short_mint: System::id(),
                initial_price_e6: 100 * PRICE_SCALE,
                initial_usdy_price_e6: usdy_px,
                initial_dex_price_e6: 100 * PRICE_SCALE,
                initial_dex_impact_bps: 100,
                initial_ewma_var_e12: 289_000_000,
                initial_ts: ts,
                initial_long_rwa: 100 * PRICE_SCALE,
                initial_senior_supply: 6_666_666_666,
                initial_short_usdc: 2_400 * PRICE_SCALE,
                initial_short_borrow_rwa: 32 * PRICE_SCALE,
                desk_rwa_reserve: 500 * PRICE_SCALE,
                desk_usdc_reserve: 200_000 * PRICE_SCALE,
            },
        }
        .data(),
        hugetail::accounts::InitializeMarket {
            admin: admin.pubkey(),
            config: common::config_pda(),
            rwa_mint,
            market: market_pda,
            system_program: System::id(),
        }
        .to_account_metas(None),
    );
    send_tx(&mut svm, &admin, &[&admin], &[init_ix]).expect("initialize_market");

    let enable_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::EnableTrading {}.data(),
        hugetail::accounts::EnableTrading {
            authority: admin.pubkey(),
            market: market_pda,
            usdc_mint,
            usdc_vault,
            long_mint,
            short_mint,
            senior_mint,
            mezz_mint,
            token_program: common::TOKEN_PROGRAM,
            system_program: System::id(),
        }
        .to_account_metas(None),
    );
    send_tx(&mut svm, &admin, &[&admin], &[enable_ix]).expect("enable_trading");

    let init_vaults_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::InitCoverVaults {}.data(),
        hugetail::accounts::InitCoverVaults {
            authority: admin.pubkey(),
            market: market_pda,
            rwa_mint,
            usdy_mint,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            rwa_token_program: common::TOKEN_2022_PROGRAM,
            token_program: common::TOKEN_PROGRAM,
            system_program: System::id(),
        }
        .to_account_metas(None),
    );
    send_tx(&mut svm, &admin, &[&admin], &[init_vaults_ix]).expect("init_cover_vaults");

    // Fund physical vaults matching initial market accounting (`long_rwa_spot`, `short_usdy_shares`).
    let m0 = decode_market(&svm.get_account(&market_pda).unwrap().data);
    let seed_rwa_src = create_token_account(
        &mut svm,
        common::TOKEN_2022_PROGRAM,
        rwa_mint,
        maker.pubkey(),
        200 * 100_000_000,
    );
    let seed_usdy_src = create_token_account(
        &mut svm,
        common::TOKEN_PROGRAM,
        usdy_mint,
        maker.pubkey(),
        20_000 * PRICE_SCALE,
    );
    let maker_usdc = create_token_account(
        &mut svm,
        common::TOKEN_PROGRAM,
        usdc_mint,
        maker.pubkey(),
        50_000 * PRICE_SCALE,
    );
    let keeper_a_usdy = create_token_account(&mut svm, common::TOKEN_PROGRAM, usdy_mint, keeper_a.pubkey(), 0);
    let keeper_b_usdy = create_token_account(&mut svm, common::TOKEN_PROGRAM, usdy_mint, keeper_b.pubkey(), 0);

    send_tx(
        &mut svm,
        &maker,
        &[&maker],
        &[
            token2022_transfer_checked_ix(
                seed_rwa_src,
                rwa_mint,
                rwa_vault,
                maker.pubkey(),
                m0.long_rwa_spot * 100, // 6-dec -> 8-dec
                8,
            ),
            spl_transfer_ix(seed_usdy_src, usdy_vault, maker.pubkey(), m0.short_usdy_shares),
        ],
    )
    .expect("fund vaults");
    assert_eq!(token_balance(&svm, &rwa_vault), m0.long_rwa_spot * 100);
    assert_eq!(token_balance(&svm, &usdy_vault), m0.short_usdy_shares);

    // 2. Price rallies $100 -> $115 (+15%): leverage jumps to ~3.29x > 2.70x upper band.
    ts += 10;
    set_clock_ts(&mut svm, ts);
    let pub_115 = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 115 * PRICE_SCALE,
            usdy_price_e6: usdy_px,
            dex_price_e6: 115 * PRICE_SCALE,
            dex_impact_bps: 100,
            dex_quote_live: true,
            usdy_swap_slip_bps: 10,
            timestamp: ts,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper_a.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_tx(&mut svm, &keeper_a, &[&keeper_a], &[pub_115]).expect("publish $115");

    let m_115 = decode_market(&svm.get_account(&market_pda).unwrap().data);
    let trig = compute_short_cover_trigger(&m_115).unwrap().expect("trigger must fire at $115");
    assert!(!trig.is_emergency);
    assert!(short_junior_leverage_bps(&m_115).unwrap() > 27_000);

    // 3. Security check: standalone `begin_short_cover` without `finalize_short_cover` MUST fail!
    let orphan_begin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::BeginShortCover {
            proposed_rwa: trig.max_rwa_to_cover,
            max_usdy_spend: 1_500 * PRICE_SCALE,
            min_out: trig.max_rwa_to_cover - 100_000,
            route_kind: ROUTE_DEX_COVER,
        }
        .data(),
        hugetail::accounts::BeginShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
            keeper_usdy: keeper_a_usdy,
            instructions_sysvar: SYSVAR_INSTRUCTIONS_ID,
            token_program: common::TOKEN_PROGRAM,
        }
        .to_account_metas(None),
    );
    assert!(
        send_tx(&mut svm, &keeper_a, &[&keeper_a], &[orphan_begin]).is_err(),
        "begin_short_cover without paired finalize must revert"
    );
    assert_eq!(token_balance(&svm, &usdy_vault), m0.short_usdy_shares);

    // 4. Failed swap (returns less than min_out): ENTIRE atomic tx reverts, leaving debt & vaults intact!
    let bad_begin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::BeginShortCover {
            proposed_rwa: trig.max_rwa_to_cover,
            max_usdy_spend: 1_500 * PRICE_SCALE,
            min_out: trig.max_rwa_to_cover,
            route_kind: ROUTE_DEX_COVER,
        }
        .data(),
        hugetail::accounts::BeginShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
            keeper_usdy: keeper_a_usdy,
            instructions_sysvar: SYSVAR_INSTRUCTIONS_ID,
            token_program: common::TOKEN_PROGRAM,
        }
        .to_account_metas(None),
    );
    let bad_fin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::FinalizeShortCover {}.data(),
        hugetail::accounts::FinalizeShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
        }
        .to_account_metas(None),
    );
    // Maker delivers 1 share less than min_out -> must revert atomically!
    let bad_fill_rwa = (trig.max_rwa_to_cover - PRICE_SCALE) * 100;
    assert!(
        send_tx(
            &mut svm,
            &keeper_a,
            &[&keeper_a, &maker],
            &[
                bad_begin,
                spl_transfer_ix(keeper_a_usdy, seed_usdy_src, keeper_a.pubkey(), 1_400 * PRICE_SCALE),
                spl_transfer_ix(keeper_a_usdy, usdy_vault, keeper_a.pubkey(), 100 * PRICE_SCALE),
                token2022_transfer_checked_ix(seed_rwa_src, rwa_mint, rwa_vault, maker.pubkey(), bad_fill_rwa, 8),
                bad_fin,
            ],
        )
        .is_err(),
        "under-filled swap must revert entire atomic tx"
    );
    let m_after_fail = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_eq!(m_after_fail.short_rwa_debt, m_115.short_rwa_debt);
    assert_eq!(token_balance(&svm, &usdy_vault), m0.short_usdy_shares);

    // 5. Successful atomic DEX cover with real 100 bps execution slippage + unspent USDY refund!
    let fill_rwa_e6 = trig.max_rwa_to_cover;
    let fill_usd = (fill_rwa_e6 as u128 * 115 * 10_100 / 10_000) as u64; // +100 bps DEX ask slippage
    let actual_usdy_cost = ((fill_usd as u128 * PRICE_SCALE as u128) / usdy_px as u128) as u64;
    let max_usdy_budget = actual_usdy_cost + 50 * PRICE_SCALE; // over-budget by 50 USDY, refunded!

    let good_begin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::BeginShortCover {
            proposed_rwa: fill_rwa_e6,
            max_usdy_spend: max_usdy_budget,
            min_out: fill_rwa_e6,
            route_kind: ROUTE_DEX_COVER,
        }
        .data(),
        hugetail::accounts::BeginShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
            keeper_usdy: keeper_a_usdy,
            instructions_sysvar: SYSVAR_INSTRUCTIONS_ID,
            token_program: common::TOKEN_PROGRAM,
        }
        .to_account_metas(None),
    );
    let good_fin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::FinalizeShortCover {}.data(),
        hugetail::accounts::FinalizeShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
        }
        .to_account_metas(None),
    );
    send_tx(
        &mut svm,
        &keeper_a,
        &[&keeper_a, &maker],
        &[
            good_begin,
            spl_transfer_ix(keeper_a_usdy, seed_usdy_src, keeper_a.pubkey(), actual_usdy_cost),
            spl_transfer_ix(keeper_a_usdy, usdy_vault, keeper_a.pubkey(), max_usdy_budget - actual_usdy_cost),
            token2022_transfer_checked_ix(seed_rwa_src, rwa_mint, rwa_vault, maker.pubkey(), fill_rwa_e6 * 100, 8),
            good_fin,
        ],
    )
    .expect("atomic DEX cover must succeed");

    let m_covered = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_eq!(m_covered.short_rwa_debt, m_115.short_rwa_debt - fill_rwa_e6);
    assert_eq!(m_covered.long_rwa_lent, m_covered.short_rwa_debt);
    assert_eq!(m_covered.long_rwa_spot, m_115.long_rwa_spot + fill_rwa_e6);
    assert_eq!(m_covered.short_usdy_shares, m_115.short_usdy_shares - actual_usdy_cost);
    assert_eq!(token_balance(&svm, &rwa_vault), m_covered.long_rwa_spot * 100);
    assert_eq!(token_balance(&svm, &usdy_vault), m_covered.short_usdy_shares);

    // 6. Competing Keeper B racing on the SAME trigger immediately fails with RebalanceNotNeeded!
    let race_begin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::BeginShortCover {
            proposed_rwa: PRICE_SCALE,
            max_usdy_spend: 200 * PRICE_SCALE,
            min_out: PRICE_SCALE,
            route_kind: ROUTE_DEX_COVER,
        }
        .data(),
        hugetail::accounts::BeginShortCover {
            keeper: keeper_b.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
            keeper_usdy: keeper_b_usdy,
            instructions_sysvar: SYSVAR_INSTRUCTIONS_ID,
            token_program: common::TOKEN_PROGRAM,
        }
        .to_account_metas(None),
    );
    let race_fin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::FinalizeShortCover {}.data(),
        hugetail::accounts::FinalizeShortCover {
            keeper: keeper_b.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
        }
        .to_account_metas(None),
    );
    assert!(
        send_tx(&mut svm, &keeper_b, &[&keeper_b], &[race_begin, race_fin]).is_err(),
        "second keeper acting on already-covered trigger must revert"
    );

    // 7. Venue outage during severe rally ($115 -> $185, dex_quote_live = false):
    //    `publish_price` MUST still succeed so the new price and loss are recognized on-chain,
    //    even while DEX cover routes are unavailable!
    ts += 10;
    set_clock_ts(&mut svm, ts);
    let pub_outage = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 185 * PRICE_SCALE,
            usdy_price_e6: usdy_px,
            dex_price_e6: 0,
            dex_impact_bps: 400,
            dex_quote_live: false,
            usdy_swap_slip_bps: 10,
            timestamp: ts,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper_a.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_tx(&mut svm, &keeper_a, &[&keeper_a], &[pub_outage]).expect("publish_price during outage");
    let m_outage = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_eq!(m_outage.oracle_price_e6, 185 * PRICE_SCALE);
    assert_eq!(m_outage.dex_quote_live, 0);
    assert!(
        short_junior_nav_e6(&m_outage).unwrap() < short_junior_nav_e6(&m_covered).unwrap(),
        "loss must be recognized on-chain during venue outage"
    );
    assert!(mezz_nav_e6(&m_outage).unwrap() <= PRICE_SCALE);

    // 8. Atomic Internal Cash Settlement (Stage-2 emergency CB during DEX stress):
    //    verifies actual USDC compensation (principal + impact fee) physically lands in `usdc_vault`!
    let trig2 = compute_short_cover_trigger(&m_outage).unwrap().expect("Stage-2 trigger active");
    assert!(trig2.is_emergency && trig2.internal_allowed);
    let repay_rwa = (trig2.max_rwa_to_cover / 2).max(PRICE_SCALE).min(trig2.max_rwa_to_cover);
    let principal_usd = (repay_rwa as u128 * trig2.settle_px_e6 as u128 / PRICE_SCALE as u128) as u64;
    let comp_usdc = ((principal_usd as u128 * (10_000 + trig2.fee_bps as u128)) / 10_000 + 10) as u64;
    let usdy_for_settle = ((comp_usdc as u128 * PRICE_SCALE as u128 * 10_010) / (usdy_px as u128 * 10_000) + 10) as u64;

    let pre_usdc_vault = token_balance(&svm, &usdc_vault);
    let int_begin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::BeginShortCover {
            proposed_rwa: repay_rwa,
            max_usdy_spend: usdy_for_settle,
            min_out: comp_usdc,
            route_kind: ROUTE_INTERNAL_SETTLE,
        }
        .data(),
        hugetail::accounts::BeginShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
            keeper_usdy: keeper_a_usdy,
            instructions_sysvar: SYSVAR_INSTRUCTIONS_ID,
            token_program: common::TOKEN_PROGRAM,
        }
        .to_account_metas(None),
    );
    let int_fin = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::FinalizeShortCover {}.data(),
        hugetail::accounts::FinalizeShortCover {
            keeper: keeper_a.pubkey(),
            market: market_pda,
            cover_vaults,
            rwa_vault,
            usdy_vault,
            usdc_vault,
        }
        .to_account_metas(None),
    );
    send_tx(
        &mut svm,
        &keeper_a,
        &[&keeper_a, &maker],
        &[
            int_begin,
            spl_transfer_ix(keeper_a_usdy, seed_usdy_src, keeper_a.pubkey(), usdy_for_settle),
            spl_transfer_ix(maker_usdc, usdc_vault, maker.pubkey(), comp_usdc),
            int_fin,
        ],
    )
    .expect("atomic internal USDC settlement must succeed");

    let m_settled = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_eq!(token_balance(&svm, &usdc_vault) - pre_usdc_vault, comp_usdc);
    assert_eq!(m_settled.long_usdc_buffer - m_outage.long_usdc_buffer, comp_usdc);
    assert!(m_settled.accrued_carry_usdc > m_outage.accrued_carry_usdc);
    assert_eq!(m_settled.internal_settle_count, 1);
    assert!(m_settled.short_rwa_debt < m_outage.short_rwa_debt);
    assert_eq!(m_settled.long_rwa_lent, m_settled.short_rwa_debt);
}
