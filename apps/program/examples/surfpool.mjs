import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccount,
  generateKeyPairSigner,
  getAddressDecoder,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Surfnet } from "@solana/surfpool";
import { loadMarketConfig } from "../scripts/lib/market-config.mjs";

const market = await loadMarketConfig();
const mint = address(market.dex.mint); // Mainnet mint of the market's RWA
const target = new URL("../target/", import.meta.url);
const idl = JSON.parse(
  await readFile(new URL("idl/hugetail_counter.json", target), "utf8"),
);
const programAddress = address(idl.address);
const instruction = idl.instructions.find((ix) => ix.name === "snapshot_mint");
const accountType = idl.accounts.find(
  (account) => account.name === "MintSnapshot",
);
const surfnet = Surfnet.startWithConfig({
  offline: false,
  remoteRpcUrl:
    process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com",
});

try {
  surfnet.deploy({
    programId: programAddress,
    soPath: fileURLToPath(new URL("deploy/hugetail_counter.so", target)),
  });
  const rpc = createSolanaRpc(surfnet.rpcUrl);
  const payer = await createKeyPairSignerFromBytes(surfnet.payerSecretKey);
  const snapshot = await generateKeyPairSigner();
  const { value: mintInfo } = await rpc
    .getAccountInfo(mint, { encoding: "jsonParsed" })
    .send();
  assert.equal(
    mintInfo?.data.parsed.type,
    "mint",
    `${market.symbol} mint unavailable on the fork`,
  );
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(payer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(blockhash, tx),
    (tx) =>
      appendTransactionMessageInstruction(
        {
          programAddress,
          accounts: [
            {
              address: payer.address,
              role: AccountRole.WRITABLE_SIGNER,
              signer: payer,
            },
            { address: mint, role: AccountRole.READONLY },
            {
              address: snapshot.address,
              role: AccountRole.WRITABLE_SIGNER,
              signer: snapshot,
            },
            {
              address: address("11111111111111111111111111111111"),
              role: AccountRole.READONLY,
            },
          ],
          data: Uint8Array.from(instruction.discriminator),
        },
        tx,
      ),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const confirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(surfnet.wsUrl),
  });
  await confirm(transaction, {
    commitment: "confirmed",
    abortSignal: AbortSignal.timeout(30_000),
  });

  const record = await fetchEncodedAccount(rpc, snapshot.address, {
    commitment: "confirmed",
  });
  assert.ok(record.exists);
  assert.equal(record.programAddress, programAddress);
  assert.deepEqual([...record.data.slice(0, 8)], accountType.discriminator);
  assert.equal(getAddressDecoder().decode(record.data.subarray(8, 40)), mint);
  const rawSupply = Buffer.from(record.data).readBigUInt64LE(40);
  assert.equal(rawSupply, BigInt(mintInfo.data.parsed.info.supply));
  console.log(`${market.symbol} snapshot verified on the local Surfpool fork`);
  console.log("Mint:", mint, "\nRaw supply:", String(rawSupply));
  console.log("Local transaction:", getSignatureFromTransaction(transaction));
} finally {
  surfnet.stop();
}
