import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Surfnet } from "@solana/surfpool";
import { loadMarketConfig } from "./lib/market-config.mjs";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM = address(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
const MINT_SPACE = 82n;
const DECIMALS = 6;
const PRICE_SCALE = 1_000_000n;

const addressEncoder = getAddressEncoder();

function u32Le(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v, 0);
  return b;
}

function u64Le(v) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v), 0);
  return b;
}

function createAccountIx({ payer, newAccount, lamports, space, owner }) {
  const data = Buffer.concat([
    u32Le(0), // SystemInstruction::CreateAccount
    u64Le(lamports),
    u64Le(space),
    Buffer.from(addressEncoder.encode(owner)),
  ]);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      {
        address: newAccount.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: newAccount,
      },
    ],
    data: new Uint8Array(data),
  };
}

function initializeMint2Ix({ mintAddress, decimals, mintAuthority }) {
  const data = Buffer.concat([
    Buffer.from([20, decimals]), // TokenInstruction::InitializeMint2
    Buffer.from(addressEncoder.encode(mintAuthority)),
    Buffer.from([0]), // COption::None for freeze_authority
  ]);
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [{ address: mintAddress, role: AccountRole.WRITABLE }],
    data: new Uint8Array(data),
  };
}

async function deriveAta(owner, mint) {
  const [ata] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [
      addressEncoder.encode(owner),
      addressEncoder.encode(TOKEN_PROGRAM),
      addressEncoder.encode(mint),
    ],
  });
  return ata;
}

function createAtaIdempotentIx({ payer, ata, owner, mint }) {
  return {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: ata, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ],
    data: Uint8Array.from([1]), // CreateIdempotent
  };
}

function mintToIx({ mint, destination, authority, amount }) {
  const data = Buffer.concat([Buffer.from([7]), u64Le(amount)]); // TokenInstruction::MintTo
  return {
    programAddress: TOKEN_PROGRAM,
    accounts: [
      { address: mint, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      {
        address: authority.address,
        role: AccountRole.READONLY_SIGNER,
        signer: authority,
      },
    ],
    data: new Uint8Array(data),
  };
}

const market = await loadMarketConfig();

// One mint per market role; the RWA and tranche tokens take their labels from the market config.
const TOKEN_SPECS = [
  {
    role: "rwa",
    ...market.tokens.rwa,
    initialSupply: BigInt(market.seed.fakeRwaSupply) * PRICE_SCALE,
  },
  {
    role: "usdc",
    symbol: "fUSDC",
    name: "Fake USDC",
    initialSupply: BigInt(market.seed.fakeUsdcSupply) * PRICE_SCALE,
  },
  { role: "senior", symbol: "htUSD", name: "Hugetail Senior USD", initialSupply: 0n },
  { role: "long", ...market.tokens.long, initialSupply: 0n },
  { role: "short", ...market.tokens.short, initialSupply: 0n },
];

const useSurfpool = process.argv.includes("--surfpool");
const rpcUrlArg =
  process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const wsUrlArg =
  process.env.SOLANA_WS_URL ??
  rpcUrlArg.replace(/^http/, "ws").replace(":8899", ":8900");

async function loadWalletSigner() {
  const keyPath = (
    process.env.SOLANA_KEYPAIR_PATH ?? "~/.config/solana/id.json"
  ).replace(/^~/, homedir());
  const raw = JSON.parse(await readFile(keyPath, "utf8"));
  return createKeyPairSignerFromBytes(Uint8Array.from(raw));
}

const surfnet = useSurfpool ? Surfnet.startWithConfig({ offline: true }) : null;

try {
  const rpcUrl = surfnet ? surfnet.rpcUrl : rpcUrlArg;
  const wsUrl = surfnet ? surfnet.wsUrl : wsUrlArg;
  const rpc = createSolanaRpc(rpcUrl);
  const confirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(wsUrl),
  });
  const payer = surfnet
    ? await createKeyPairSignerFromBytes(surfnet.payerSecretKey)
    : await loadWalletSigner();

  const rentLamports = await rpc
    .getMinimumBalanceForRentExemption(MINT_SPACE)
    .send();

  const created = {};

  for (const spec of TOKEN_SPECS) {
    const mintSigner = await generateKeyPairSigner();
    const instructions = [
      createAccountIx({
        payer,
        newAccount: mintSigner,
        lamports: rentLamports,
        space: MINT_SPACE,
        owner: TOKEN_PROGRAM,
      }),
      initializeMint2Ix({
        mintAddress: mintSigner.address,
        decimals: DECIMALS,
        mintAuthority: payer.address,
      }),
    ];

    let ata = null;
    if (spec.initialSupply > 0n) {
      ata = await deriveAta(payer.address, mintSigner.address);
      instructions.push(
        createAtaIdempotentIx({
          payer,
          ata,
          owner: payer.address,
          mint: mintSigner.address,
        }),
        mintToIx({
          mint: mintSigner.address,
          destination: ata,
          authority: payer,
          amount: spec.initialSupply,
        }),
      );
    }

    const { value: blockhash } = await rpc.getLatestBlockhash().send();
    let message = pipe(
      createTransactionMessage({ version: 0 }),
      (tx) => setTransactionMessageFeePayerSigner(payer, tx),
      (tx) => setTransactionMessageLifetimeUsingBlockhash(blockhash, tx),
    );
    for (const ix of instructions) {
      message = appendTransactionMessageInstruction(ix, message);
    }

    const tx = await signTransactionMessageWithSigners(message);
    assertIsTransactionWithBlockhashLifetime(tx);
    await confirm(tx, {
      commitment: "confirmed",
      abortSignal: AbortSignal.timeout(30_000),
    });

    const { value: mintInfo } = await rpc
      .getAccountInfo(mintSigner.address, { encoding: "jsonParsed" })
      .send();
    assert.equal(mintInfo?.data.parsed.type, "mint", `${spec.symbol} mint check`);
    assert.equal(
      BigInt(mintInfo.data.parsed.info.supply),
      spec.initialSupply,
      `${spec.symbol} supply check`,
    );

    created[spec.role] = {
      symbol: spec.symbol,
      name: spec.name,
      mint: mintSigner.address,
      decimals: DECIMALS,
      supply: spec.initialSupply.toString(),
      ata,
      signature: getSignatureFromTransaction(tx),
    };
  }

  const outDir = resolve(new URL("../.keys", import.meta.url).pathname);
  await mkdir(outDir, { recursive: true });
  const outPath = resolve(outDir, useSurfpool ? "surfpool-mints.json" : "demo-mints.json");
  await writeFile(
    outPath,
    JSON.stringify(
      {
        market: market.symbol,
        network: useSurfpool ? "surfpool-ephemeral" : rpcUrl,
        authority: payer.address,
        createdAt: new Date().toISOString(),
        mints: created,
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(
    `Created ${TOKEN_SPECS.length} SPL Token mints on ${useSurfpool ? "Surfpool" : rpcUrl}`,
  );
  for (const v of Object.values(created)) {
    const humanSupply = (Number(v.supply) / 1_000_000).toLocaleString();
    console.log(`  ${v.symbol.padEnd(8)} ${v.mint}  (supply: ${humanSupply})`);
  }
  console.log("Saved mint manifest to:", outPath);
} finally {
  surfnet?.stop();
}
