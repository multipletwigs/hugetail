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
        math::{long_effective_cr_bps, mezz_deposit_capacity_usd, short_cr_bps, short_junior_leverage_bps},
        state::Market,
    },
};

fn set_clock_ts(svm: &mut anchor_v2_testing::litesvm::LiteSVM, unix_timestamp: i64) {
    let clock_id = "SysvarC1ock11111111111111111111111111111111"
        .parse::<Address>()
        .unwrap();
    let mut acct = svm.get_account(&clock_id).expect("Clock sysvar");
    // Advance Solana slot at 2.5 slots/sec (~400ms/slot) alongside unix_timestamp.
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
    assert_eq!(
        data.len(),
        <Account<Market> as Space>::INIT_SPACE,
        "unexpected Market account size"
    );
    *bytemuck::from_bytes::<Market>(&data[8..])
}

#[test]
fn test_dual_pool_lifecycle_and_rebalancing() {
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
    set_clock_ts(&mut svm, 1_700_000_000);
    svm.airdrop(&keeper.pubkey(), 2_000_000_000).unwrap();

    // 1. Initialize market @ $200 RWA, $1.15 USDY, 27% realized EWMA vol (~289_000_000):
    //    Long: 100 RWA ($20k), $13,333.33 htUSD (150% CR)
    //    Short: 30 RWA borrowed ($6k debt), $4.5k cushion ($1.5k Leveraged Earn + $3k Jr -> 175% Pool CR, 2.0x Short!)
    let usdy_px = 1_150_000u64;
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
                initial_ewma_var_e12: 289_000_000,
                initial_ts: 1_700_000_000,
                initial_long_rwa: 100 * PRICE_SCALE,
                initial_senior_supply: 13_333_333_333,
                initial_short_usdc: 4_500 * PRICE_SCALE,
                initial_short_borrow_rwa: 30 * PRICE_SCALE,
                desk_rwa_reserve: 500 * PRICE_SCALE,
                desk_usdc_reserve: 200_000 * PRICE_SCALE,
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

    let m0 = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_eq!(m0.long_rwa_spot, 70 * PRICE_SCALE);
    assert_eq!(m0.long_rwa_lent, 30 * PRICE_SCALE);
    assert_eq!(long_effective_cr_bps(&m0).unwrap(), 15_000);
    assert!((17_495..=17_505).contains(&short_cr_bps(&m0).unwrap()));
    assert!((19_990..=20_010).contains(&short_junior_leverage_bps(&m0).unwrap())); // 2.00x!

    // 2. Unauthorized price publish must fail.
    let rogue = Keypair::new();
    svm.airdrop(&rogue.pubkey(), 1_000_000_000).unwrap();
    let bad_price_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 180 * PRICE_SCALE,
            usdy_price_e6: usdy_px,
            dex_price_e6: 180 * PRICE_SCALE,
            dex_impact_bps: 127,
            dex_quote_live: true,
            usdy_swap_slip_bps: 10,
            timestamp: 1_700_000_100,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: rogue.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    assert!(send_ix!(svm, rogue, &[&rogue], bad_price_ix).is_err());

    // 3. Price drops -15% ($200 -> $170): Long CR < 135% -> keeper rebalances Long Pool.
    set_clock_ts(&mut svm, 1_700_000_100);
    let drop_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 170 * PRICE_SCALE,
            usdy_price_e6: usdy_px,
            dex_price_e6: 170 * PRICE_SCALE,
            dex_impact_bps: 127,
            dex_quote_live: true,
            usdy_swap_slip_bps: 10,
            timestamp: 1_700_000_100,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, keeper, &[&keeper], drop_ix).expect("publish_price drop");

    let reb_long_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::RebalanceLong {}.data(),
        hugetail::accounts::RebalanceMarket {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, keeper, &[&keeper], reb_long_ix).expect("rebalance_long");

    let m_after_long = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(m_after_long.long_usdc_buffer > 0);
    assert!((14_990..=15_010).contains(&long_effective_cr_bps(&m_after_long).unwrap()));

    // 4. Severe +38% rally ($200 -> $276) WITH >300 bps oracle-vs-DEX divergence & DEX stress:
    //    Stage-2 CB MUST NOT deadlock — executes emergency Internal Settlement at max(oracle, dex)!
    set_clock_ts(&mut svm, 1_700_000_200);
    let rally_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 276 * PRICE_SCALE,
            usdy_price_e6: 1_155_000, // live USDY appreciated!
            dex_price_e6: 285 * PRICE_SCALE, // +326 bps divergence!
            dex_impact_bps: 250,
            dex_quote_live: true,
            usdy_swap_slip_bps: 10,
            timestamp: 1_700_000_200,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, keeper, &[&keeper], rally_ix).expect("publish_price rally");

    let m_rally = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(short_cr_bps(&m_rally).unwrap() < 13_000);

    let reb_short_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::RebalanceShort {
            prefer_internal: true,
        }
        .data(),
        hugetail::accounts::RebalanceMarket {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, keeper, &[&keeper], reb_short_ix).expect("rebalance_short");

    let m_after_short = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(m_after_short.short_rwa_debt < m_rally.short_rwa_debt);
    assert!(m_after_short.internal_settle_count >= 1);
    assert!(m_after_short.long_usdc_buffer > m_rally.long_usdc_buffer);

    // 5. Warp on-chain Clock +7 days & call clock-driven `accrue_carry` (0 args -> impossible to spoof now_ts!)
    set_clock_ts(&mut svm, 1_700_000_000 + 7 * 86_400);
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

    let m_carry = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(m_carry.senior_index_e6 > PRICE_SCALE, "htUSD Senior index must appreciate!");
    assert!(m_carry.mezz_index_e6 > PRICE_SCALE, "xhtUSD Leveraged Earn index must appreciate!");
    assert!(m_carry.accrued_carry_usdc > m_after_short.accrued_carry_usdc);

    // 6. Dynamic liquidity-derived caps (`update_caps`): tighten per-deposit cap to $2k -> $3k deposit rejects, $1k succeeds!
    let caps_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::UpdateCaps {
            max_long_tvl_usd: 62_500 * PRICE_SCALE,
            max_short_debt_usd: 18_750 * PRICE_SCALE,
            max_single_deposit_usd: 2_000 * PRICE_SCALE,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, keeper, &[&keeper], caps_ix).expect("update_caps");

    // The last publish is now 7 days old: user actions must reject the stale price until the keeper republishes.
    let stale_mezz_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::DepositMezz {
            usdc_amount: 500 * PRICE_SCALE,
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    assert!(
        send_ix!(svm, payer, &[&payer], stale_mezz_ix.clone()).is_err(),
        "user action must reject a price older than max_staleness_slots"
    );

    // Re-publishing the old cached observation timestamp MUST fail and MUST NOT refresh freshness!
    let cached_repub_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 276 * PRICE_SCALE,
            usdy_price_e6: 1_155_000,
            dex_price_e6: 285 * PRICE_SCALE,
            dex_impact_bps: 250,
            dex_quote_live: true,
            usdy_swap_slip_bps: 10,
            timestamp: 1_700_000_200, // cached old timestamp!
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    assert!(
        send_ix!(svm, keeper, &[&keeper], cached_repub_ix).is_err(),
        "re-publishing a cached observation timestamp must fail"
    );
    assert!(
        send_ix!(svm, payer, &[&payer], stale_mezz_ix).is_err(),
        "failed cached republish must NOT refresh staleness"
    );

    let fresh_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::PublishPrice {
            price_e6: 276 * PRICE_SCALE,
            usdy_price_e6: 1_155_000,
            dex_price_e6: 285 * PRICE_SCALE,
            dex_impact_bps: 250,
            dex_quote_live: true,
            usdy_swap_slip_bps: 10,
            timestamp: 1_700_000_000 + 7 * 86_400,
        }
        .data(),
        hugetail::accounts::PublishPrice {
            keeper: keeper.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, keeper, &[&keeper], fresh_ix).expect("publish_price refresh");

    // 7. Leveraged Earn door: verify >$2,000 dynamic single deposit cap rejects, then enforce the tighter demand limit.
    let bad_whale_mezz = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::DepositMezz {
            usdc_amount: 3_000 * PRICE_SCALE, // exceeds dynamic $2,000 cap!
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    assert!(send_ix!(svm, payer, &[&payer], bad_whale_mezz).is_err());

    let refreshed = decode_market(&svm.get_account(&market_pda).unwrap().data);
    let room = mezz_deposit_capacity_usd(&refreshed).unwrap();
    assert!(room > PRICE_SCALE && room < 2_000 * PRICE_SCALE, "room={room}");
    let deposit = |usdc_amount| Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::DepositMezz { usdc_amount }.data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    let rejected = send_ix!(svm, payer, &[&payer], deposit(room + 1)).unwrap_err();
    assert!(format!("{:?}", rejected.err).contains("Custom(6022)"));
    send_ix!(svm, payer, &[&payer], deposit(room)).expect("deposit up to the demand cap");
    let filled = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(mezz_deposit_capacity_usd(&filled).unwrap() < room / 100);
    assert!(send_ix!(svm, payer, &[&payer], deposit(room / 2)).is_err());

    let wd_mezz_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::WithdrawMezz {
            mezz_shares: (filled.short_mezz_supply - refreshed.short_mezz_supply) / 2,
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, payer, &[&payer], wd_mezz_ix).expect("withdraw_mezz");
    let withdrawn = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert!(mezz_deposit_capacity_usd(&withdrawn).unwrap() > room / 3);

    // 7. Open additional short & redeem senior at appreciated `senior_index_e6`.
    let open_short_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::OpenShort {
            usdc_margin: 500 * PRICE_SCALE,
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, payer, &[&payer], open_short_ix).expect("open_short");

    let redeem_senior_ix = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::RedeemSenior {
            senior_amount: 1_000 * PRICE_SCALE,
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    send_ix!(svm, payer, &[&payer], redeem_senior_ix).expect("redeem_senior");

    let m_final = decode_market(&svm.get_account(&market_pda).unwrap().data);
    assert_eq!(m_final.senior_supply, m_carry.senior_supply - 1_000 * PRICE_SCALE);
    assert_eq!(m_final.long_rwa_lent, m_final.short_rwa_debt);

    // 8. Long Junior withdrawal CR floor: redeeming 95% of xRWA-L would breach 135% CR and MUST revert!
    let bad_redeem_long = Instruction::new_with_bytes(
        program_id,
        &hugetail::instruction::RedeemLong {
            shares: (m_final.long_junior_supply * 95) / 100,
        }
        .data(),
        hugetail::accounts::MarketUserAction {
            user: payer.pubkey(),
            market: market_pda,
        }
        .to_account_metas(None),
    );
    assert!(
        send_ix!(svm, payer, &[&payer], bad_redeem_long).is_err(),
        "redeem_long must reject withdrawals that push Long CR below 135%"
    );
}
