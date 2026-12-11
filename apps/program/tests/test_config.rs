mod common;

use {
    anchor_lang::{
        accounts::Account, bytemuck, programs::System, solana_program::instruction::Instruction,
        Address, Id, InstructionData, Space, ToAccountMetas,
    },
    anchor_v2_testing::{Keypair, Signer},
    hugetail::{
        constants::{MARKET_SEED, PRICE_SCALE},
        instructions::InitializeMarketArgs,
        state::{Config, Market},
    },
    solana_account::Account as RawAccount,
};

fn market_pda(rwa_mint: &Address) -> Address {
    Address::find_program_address(&[MARKET_SEED, rwa_mint.as_ref()], &hugetail::id()).0
}

fn initialize_market_ix(admin: &Address, rwa_mint: &Address) -> Instruction {
    Instruction::new_with_bytes(
        hugetail::id(),
        &hugetail::instruction::InitializeMarket {
            args: InitializeMarketArgs {
                keeper: *admin,
                usdc_mint: Address::default(),
                senior_mint: Address::default(),
                long_mint: Address::default(),
                short_mint: Address::default(),
                initial_price_e6: 200 * PRICE_SCALE,
                initial_usdy_price_e6: 1_150_000,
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
            admin: *admin,
            config: common::config_pda(),
            rwa_mint: *rwa_mint,
            market: market_pda(rwa_mint),
            system_program: System::id(),
        }
        .to_account_metas(None),
    )
}

fn set_admin_ix(admin: &Address, new_admin: &Address) -> Instruction {
    Instruction::new_with_bytes(
        hugetail::id(),
        &hugetail::instruction::SetAdmin { new_admin: *new_admin }.data(),
        hugetail::accounts::SetAdmin { admin: *admin, config: common::config_pda() }
            .to_account_metas(None),
    )
}

fn read_market(svm: &anchor_v2_testing::litesvm::LiteSVM, rwa_mint: &Address) -> Market {
    let data = svm.get_account(&market_pda(rwa_mint)).expect("market").data;
    assert_eq!(data.len(), <Account<Market> as Space>::INIT_SPACE);
    *bytemuck::from_bytes::<Market>(&data[8..])
}

fn funded(svm: &mut anchor_v2_testing::litesvm::LiteSVM) -> Keypair {
    let kp = Keypair::new();
    svm.airdrop(&kp.pubkey(), 2_000_000_000).unwrap();
    kp
}

#[test]
fn only_the_upgrade_authority_can_create_the_config() {
    let authority = Keypair::new();
    let mut svm = common::deploy(&authority.pubkey());
    svm.airdrop(&authority.pubkey(), 2_000_000_000).unwrap();
    let rogue = funded(&mut svm);

    let ix = common::initialize_config_ix(&rogue.pubkey(), &rogue.pubkey());
    assert!(common::send(&mut svm, &rogue, &[&rogue], ix).is_err());

    // A look-alike ProgramData naming the rogue as authority is rejected by address.
    let fake = Keypair::new().pubkey();
    let mut data = vec![0u8; 45];
    data[0..4].copy_from_slice(&3u32.to_le_bytes());
    data[12] = 1;
    data[13..45].copy_from_slice(rogue.pubkey().as_ref());
    svm.set_account(
        fake,
        RawAccount {
            lamports: 1_000_000,
            data,
            owner: hugetail::constants::BPF_LOADER_UPGRADEABLE,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    let mut spoofed = common::initialize_config_ix(&rogue.pubkey(), &rogue.pubkey());
    spoofed.accounts[1].pubkey = fake;
    assert!(common::send(&mut svm, &rogue, &[&rogue], spoofed).is_err());

    let admin = Keypair::new().pubkey();
    let ix = common::initialize_config_ix(&authority.pubkey(), &admin);
    common::send(&mut svm, &authority, &[&authority], ix).expect("initialize_config");
    let data = svm.get_account(&common::config_pda()).unwrap().data;
    assert_eq!(bytemuck::from_bytes::<Config>(&data[8..]).admin, admin);

    // The config exists once: even the upgrade authority cannot create it again.
    let again = common::initialize_config_ix(&authority.pubkey(), &authority.pubkey());
    assert!(common::send(&mut svm, &authority, &[&authority], again).is_err());
}

#[test]
fn only_the_admin_can_create_a_market_for_a_real_mint() {
    let admin = Keypair::new();
    let mut svm = common::deploy_with_admin(&admin);
    let rogue = funded(&mut svm);
    let mint = common::create_mint(&mut svm, common::TOKEN_2022_PROGRAM, 8);

    // A stranger cannot claim the mint's market PDA.
    let ix = initialize_market_ix(&rogue.pubkey(), &mint);
    assert!(common::send(&mut svm, &rogue, &[&rogue], ix).is_err());

    // An address that is not a mint cannot get a market.
    let not_a_mint = funded(&mut svm).pubkey();
    let ix = initialize_market_ix(&admin.pubkey(), &not_a_mint);
    assert!(common::send(&mut svm, &admin, &[&admin], ix).is_err());

    // The admin can, for a Token-2022 mint; the market records its decimals and authority.
    let ix = initialize_market_ix(&admin.pubkey(), &mint);
    common::send(&mut svm, &admin, &[&admin], ix).expect("initialize_market");
    let market = read_market(&svm, &mint);
    assert_eq!(market.rwa_mint, mint);
    assert_eq!(market.rwa_decimals, 8);
    assert_eq!(market.authority, admin.pubkey());
}

#[test]
fn the_admin_role_can_be_handed_over() {
    let admin = Keypair::new();
    let mut svm = common::deploy_with_admin(&admin);
    let next = funded(&mut svm);

    let ix = set_admin_ix(&next.pubkey(), &next.pubkey());
    assert!(common::send(&mut svm, &next, &[&next], ix).is_err(), "only the admin hands over");

    let ix = set_admin_ix(&admin.pubkey(), &next.pubkey());
    common::send(&mut svm, &admin, &[&admin], ix).expect("set_admin");

    let mint = common::create_mint(&mut svm, common::TOKEN_PROGRAM, 6);
    let ix = initialize_market_ix(&admin.pubkey(), &mint);
    assert!(common::send(&mut svm, &admin, &[&admin], ix).is_err(), "old admin is out");
    let ix = initialize_market_ix(&next.pubkey(), &mint);
    common::send(&mut svm, &next, &[&next], ix).expect("new admin creates the market");
    assert_eq!(read_market(&svm, &mint).rwa_decimals, 6);
}
