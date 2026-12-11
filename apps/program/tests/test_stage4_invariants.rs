mod common;

use {
    anchor_lang::{
        accounts::Account, bytemuck, programs::System, solana_program::instruction::Instruction,
        Address, Id, InstructionData, Space, ToAccountMetas,
    },
    anchor_v2_testing::{Keypair, Message, Signer, VersionedMessage, VersionedTransaction},
    hugetail::{
        constants::{MARKET_SEED, PRICE_SCALE},
        instructions::InitializeMarketArgs,
        math::{
            compute_long_rebalance, compute_short_rebalance, long_tvl_usd, mezz_liability_usd,
            rwa_to_usd, senior_liability_usd, short_cr_bps, short_vault_usd,
            target_short_leverage_bps, LongRebalanceAction, ShortRebalanceAction,
        },
        state::Market,
    },
};

fn set_clock_ts(svm: &mut anchor_v2_testing::litesvm::LiteSVM, unix_timestamp: i64) {
    let clock_id = "SysvarC1ock11111111111111111111111111111111"
        .parse::<Address>()
        .unwrap();
    let mut acct = svm.get_account(&clock_id).expect("Clock sysvar");
    let slot = ((unix_timestamp.saturating_sub(1_700_000_000).max(0) as u64) * 5) / 2 + 1;
    acct.data[0..8].copy_from_slice(&slot.to_le_bytes());
    acct.data[32..40].copy_from_slice(&unix_timestamp.to_le_bytes());
    svm.set_account(clock_id, acct).unwrap();
}

macro_rules! send_ix {
    ($svm:expr, $payer:expr, $signers:expr, $ix:expr) => {{
        let blockhash = $svm.latest_blockhash();
        let msg = Message::new_with_blockhash(&[$ix], Some(&$payer.pubkey()), &blockhash);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), $signers).unwrap();
        $svm.send_transaction(tx)
    }};
}

fn decode_market(data: &[u8]) -> Market {
    assert_eq!(data.len(), <Account<Market> as Space>::INIT_SPACE);
    *bytemuck::from_bytes::<Market>(&data[8..])
}

/// Verifies EVERY core protocol invariant after any compiled BPF instruction!
fn assert_all_invariants(m: &Market, label: &str) {
    // 1. Exact internal stock-loan conservation
    assert_eq!(
        m.long_rwa_lent, m.short_rwa_debt,
        "[{label}] internal loan mismatch: lent={} vs debt={}",
        m.long_rwa_lent, m.short_rwa_debt
    );

    // 2. Senior htUSD 100% solvency (including accrued `senior_index_e6` yield!)
    let tvl = long_tvl_usd(m).unwrap();
    let sr_liab = senior_liability_usd(m).unwrap();
    assert!(
        tvl >= sr_liab,
        "[{label}] SENIOR INSOLVENCY: long_tvl={tvl} < senior_liability={sr_liab}"
    );

    // 3. Short Pool 100% debt coverage via real USDY shares
    let debt_usd = rwa_to_usd(m.short_rwa_debt, m.oracle_price_e6).unwrap();
    let vault_usd = short_vault_usd(m).unwrap();
    assert!(
        vault_usd >= debt_usd,
        "[{label}] SHORT BAD DEBT: vault_usd={vault_usd} < debt_usd={debt_usd}"
    );

    // 4. Mezzanine `mUSDC` priority cushion (including accrued `mezz_index_e6` 10% APR!) intact
    let total_short_eq = vault_usd - debt_usd;
    let mezz_liab = mezz_liability_usd(m).unwrap();
    assert!(
        total_short_eq >= mezz_liab,
        "[{label}] MEZZANINE IMPAIRED: eq={total_short_eq} < mezz_liability={mezz_liab}"
    );
}

#[test]
fn test_stage4_real_stress_replay_and_bank_run_invariants() {
    let program_id = hugetail::id();
    let payer = Keypair::new();
    let keeper = Keypair::new();
    let usdc_mint = Keypair::new();
    let senior_mint = Keypair::new();
    let long_mint = Keypair::new();
    let short_mint = Keypair::new();

    // The payer is the upgrade authority and config admin, so it may create the market.
    let mut svm = common::deploy_with_admin(&payer);
    let rwa_mint = common::create_mint(&mut svm, common::TOKEN_PROGRAM, 6);
    let (market_pda, _bump) =
        Address::find_program_address(&[MARKET_SEED, rwa_mint.as_ref()], &program_id);
    svm.airdrop(&keeper.pubkey(), 5_000_000_000).unwrap();

    // 100 RWA @ $200 ($20k), $13,333 htUSD (150% CR), 45 RWA lent ($9k debt, $6.75k cushion -> 175% CR, 2.0x Short!)
    let start_ts: i64 = 1_700_000_000;
    set_clock_ts(&mut svm, start_ts);
    let mut usdy_px: u64 = 1_150_000; // $1.1500 live USDY
    let init_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::InitializeMarket {
            args: InitializeMarketArgs {
                keeper: keeper.pubkey(),
                usdc_mint: usdc_mint.pubkey(),
                senior_mint: senior_mint.pubkey(),
                long_mint: long_mint.pubkey(),
                short_mint: short_mint.pubkey(),
                initial_price_e6: 200 * PRICE_SCALE,
                initial_usdy_price_e6: usdy_px,
                initial_dex_price_e6: 200 * PRICE_SCALE,
                initial_dex_impact_bps: 127,
                initial_ewma_var_e12: 289_000_000, // 27% realized vol
                initial_ts: start_ts,
                initial_long_rwa: 100 * PRICE_SCALE,
                initial_senior_supply: 13_333_333_333,
                initial_short_usdc: 6_750 * PRICE_SCALE,
                initial_short_borrow_rwa: 45 * PRICE_SCALE,
                desk_rwa_reserve: 500 * PRICE_SCALE,
                desk_usdc_reserve: 500_000 * PRICE_SCALE,
            },
        }
        .data(),
        hugetail::accounts::InitializeMarket {
            admin: payer.pubkey(),
            config: common::config_pda(),
            rwa_mint,
            market: market_pda,
            system_program: System::id(),
        }
        .to_account_metas(None),
    );
    send_ix!(svm, payer, &[&payer], init_ix).expect("initialize_market");

    let m_init = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_all_invariants(&m_init, "init");

    // Bear chop (-28%) -> +105% rally -> +26% single-tick overnight gap -> -18% crash -> 90% Senior bank run
    let price_path_usd: &[u64] = &[
        196, 188, 178, 168, 155, 144, 152, 161, 172, 185, 198, 212, 228, 245, 265, 290, 320, 355,
        447, 430, 405, 375, 340, 310, 285,
    ];

    let mut ts = start_ts;
    for (step, &px_usd) in price_path_usd.iter().enumerate() {
        svm.expire_blockhash();
        ts += 86_400;
        set_clock_ts(&mut svm, ts);
        // Organic ~4.5% APR daily USDY appreciation (+142 per $1.15 per day)
        usdy_px += 142;

        let pub_ix = Instruction::new_with_bytes(
            program_id,
            &hugetail::instruction::PublishPrice {
                price_e6: px_usd * PRICE_SCALE,
                usdy_price_e6: usdy_px,
                dex_price_e6: px_usd * PRICE_SCALE,
                dex_impact_bps: 127,
                dex_quote_live: true,
                usdy_swap_slip_bps: 10,
                timestamp: ts,
            }
            .data(),
            hugetail::accounts::PublishPrice {
                keeper: keeper.pubkey(),
                market: market_pda,
            }
            .to_account_metas(None),
        );
        send_ix!(svm, keeper, &[&keeper], pub_ix).expect("publish_price");

        let carry_ix = Instruction::new_with_bytes(
            program_id,
            &hugetail::instruction::AccrueCarry {}.data(),
            hugetail::accounts::RebalanceMarket {
                keeper: keeper.pubkey(),
                market: market_pda,
            }
            .to_account_metas(None),
        );
        send_ix!(svm, keeper, &[&keeper], carry_ix).expect("accrue_carry");

        let m_pre = decode_market(&svm.get_account(&market_pda).unwrap().data);
        if compute_long_rebalance(&m_pre).unwrap() != LongRebalanceAction::None {
            let ix = Instruction::new_with_bytes(
                program_id,
                &hugetail::instruction::RebalanceLong {}.data(),
                hugetail::accounts::RebalanceMarket {
                    keeper: keeper.pubkey(),
                    market: market_pda,
                }
                .to_account_metas(None),
            );
            send_ix!(svm, keeper, &[&keeper], ix).expect("rebalance_long");
        }

        let m_mid = decode_market(&svm.get_account(&market_pda).unwrap().data);
        if compute_short_rebalance(&m_mid, false).unwrap() != ShortRebalanceAction::None {
            let ix = Instruction::new_with_bytes(
                program_id,
                &hugetail::instruction::RebalanceShort {
                    prefer_internal: false,
                }
                .data(),
                hugetail::accounts::RebalanceMarket {
                    keeper: keeper.pubkey(),
                    market: market_pda,
                }
                .to_account_metas(None),
            );
            send_ix!(svm, keeper, &[&keeper], ix).expect("rebalance_short");
        }

        let m_post = decode_market(&svm.get_account(&market_pda).unwrap().data);
        assert_all_invariants(&m_post, &format!("step-{step}-px-{px_usd}"));
    }

    let m_after_replay = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(
        m_after_replay.senior_index_e6 > PRICE_SCALE,
        "expected Senior htUSD index to earn positive yield!"
    );
    assert!(
        m_after_replay.mezz_index_e6 > PRICE_SCALE,
        "expected Mezzanine mUSDC index to earn positive yield!"
    );
    assert!(
        target_short_leverage_bps(m_after_replay.ewma_var_e12) <= 20_000,
        "expected EWMA adaptive leverage to stay conservative (<=2.0x) after +26% vol spike"
    );
    assert!(short_cr_bps(&m_after_replay).unwrap() >= 13_000);

    // 90% Senior htUSD Bank Run -> must succeed 100% via Forced Short Recall!
    let bank_run_shares = (m_after_replay.senior_supply * 90) / 100;
    let bank_run_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::RedeemSenior {
            senior_amount: bank_run_shares,
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, payer, &[&payer], bank_run_ix).expect("90% Senior bank run must stay 100% liquid!");

    let m_final = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_all_invariants(&m_final, "post-90%-bank-run");
    assert_eq!(m_final.senior_supply, m_after_replay.senior_supply - bank_run_shares);
}
