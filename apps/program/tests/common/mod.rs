//! Shared setup for the integration tests: deploying the program with an admin config and
//! writing the mint accounts a market needs.
#![allow(dead_code)]

use {
    anchor_lang::{
        programs::System, solana_program::instruction::Instruction, Address, Id, InstructionData,
        ToAccountMetas,
    },
    anchor_v2_testing::{
        litesvm::{types::TransactionResult, LiteSVM},
        Keypair, Message, Signer, VersionedMessage, VersionedTransaction,
    },
    hugetail::constants::{BPF_LOADER_UPGRADEABLE, CONFIG_SEED},
    solana_account::Account,
};

pub const TOKEN_PROGRAM: Address =
    anchor_lang::address!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_PROGRAM: Address =
    anchor_lang::address!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

pub fn send(
    svm: &mut LiteSVM,
    payer: &Keypair,
    signers: &[&Keypair],
    ix: Instruction,
) -> TransactionResult {
    let blockhash = svm.latest_blockhash();
    let msg = Message::new_with_blockhash(&[ix], Some(&payer.pubkey()), &blockhash);
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
    svm.send_transaction(tx)
}

/// A fresh svm with the program deployed and `upgrade_authority` recorded as its upgrade
/// authority (LiteSVM leaves the ProgramData authority unset).
pub fn deploy(upgrade_authority: &Address) -> LiteSVM {
    let mut svm = anchor_v2_testing::svm();
    svm.add_program(hugetail::id(), include_bytes!("../../target/deploy/hugetail.so"))
        .unwrap();
    let program_data = program_data();
    let mut acct = svm.get_account(&program_data).expect("ProgramData");
    // ProgramData metadata: u32 tag, u64 slot, then Option<Address> at byte 12.
    acct.data[12] = 1;
    acct.data[13..45].copy_from_slice(upgrade_authority.as_ref());
    svm.set_account(program_data, acct).unwrap();
    svm
}

pub fn program_data() -> Address {
    Address::find_program_address(&[hugetail::id().as_ref()], &BPF_LOADER_UPGRADEABLE).0
}

pub fn config_pda() -> Address {
    Address::find_program_address(&[CONFIG_SEED], &hugetail::id()).0
}

pub fn initialize_config_ix(upgrade_authority: &Address, admin: &Address) -> Instruction {
    Instruction::new_with_bytes(
        hugetail::id(),
        &hugetail::instruction::InitializeConfig { admin: *admin }.data(),
        hugetail::accounts::InitializeConfig {
            upgrade_authority: *upgrade_authority,
            program_data: program_data(),
            config: config_pda(),
            system_program: System::id(),
        }
        .to_account_metas(None),
    )
}

/// Deploys the program, funds `admin` and makes it the upgrade authority and config admin.
pub fn deploy_with_admin(admin: &Keypair) -> LiteSVM {
    let mut svm = deploy(&admin.pubkey());
    svm.airdrop(&admin.pubkey(), 5_000_000_000).unwrap();
    send(&mut svm, admin, &[admin], initialize_config_ix(&admin.pubkey(), &admin.pubkey()))
        .expect("initialize_config");
    svm
}

/// Writes an initialized mint with no authorities, owned by `token_program`.
pub fn create_mint(svm: &mut LiteSVM, token_program: Address, decimals: u8) -> Address {
    let mint = Keypair::new().pubkey();
    // SPL mint layout: mint authority (36), supply (8), decimals (1), initialized (1), freeze (36).
    let mut data = vec![0u8; 82];
    data[44] = decimals;
    data[45] = 1;
    svm.set_account(
        mint,
        Account {
            lamports: 1_461_600,
            data,
            owner: token_program,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();
    mint
}
