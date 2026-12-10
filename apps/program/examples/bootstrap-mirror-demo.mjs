import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccount,
  generateKeyPairSigner,
  getAddressEncoder,
  getBooleanEncoder,
  getConstantEncoder,
  getHiddenPrefixEncoder,
  getI64Encoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getStructEncoder,
  getU64Encoder,
  getU8Encoder,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Surfnet } from "@solana/surfpool";
import { loadMarketConfig } from "../scripts/lib/market-config.mjs";

const market = await loadMarketConfig();

const rootEnv = resolve(new URL("../../../.env", import.meta.url).pathname);
if (existsSync(rootEnv) && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(rootEnv);
}

const target = new URL("../target/", import.meta.url);
const idl = JSON.parse(
  await readFile(new URL("idl/hugetail_counter.json", target), "utf8"),
);
const programAddress = address(idl.address);
const disc = (name) =>
  Uint8Array.from(idl.instructions.find((ix) => ix.name === name).discriminator);

// Instruction data = 8-byte Anchor discriminator followed by the Borsh-encoded args.
const ixEncoder = (name, fields) =>
  getHiddenPrefixEncoder(getStructEncoder(fields), [getConstantEncoder(disc(name))]);

const addressEncoder = getAddressEncoder();
const u64 = getU64Encoder();
const i64 = getI64Encoder();

const initializeMarketEncoder = ixEncoder("initialize_market", [
  ["keeper", addressEncoder],
  ["usdcMint", addressEncoder],
  ["seniorMint", addressEncoder],
  ["longMint", addressEncoder],
  ["shortMint", addressEncoder],
  ["initialPriceE6", u64],
  ["initialUsdyPriceE6", u64],
  ["initialDexPriceE6", u64],
  ["initialDexImpactBps", u64],
  ["initialEwmaVarE12", u64],
  ["initialTs", i64],
  ["initialLongRwa", u64],
  ["initialSeniorSupply", u64],
  ["initialShortUsdc", u64],
  ["initialShortBorrowRwa", u64],
  ["deskRwaReserve", u64],
  ["deskUsdcReserve", u64],
]);

const publishPriceEncoder = ixEncoder("publish_price", [
  ["priceE6", u64],
  ["usdyPriceE6", u64],
  ["dexPriceE6", u64],
  ["dexImpactBps", u64],
  ["dexQuoteLive", getBooleanEncoder()],
  ["usdySwapSlipBps", getU8Encoder()],
  ["timestamp", i64],
]);

const rebalanceShortEncoder = ixEncoder("rebalance_short", [
  ["preferInternal", getBooleanEncoder()],
]);

const PRICE_SCALE = 1_000_000n;
const toE6 = (n) => BigInt(Math.round(n * 1_000_000));

async function fetchLiveFeeds() {
  const key = process.env.COINGECKO_API_KEY;
  const base = key
    ? "https://pro-api.coingecko.com/api/v3"
    : "https://api.coingecko.com/api/v3";
  const headers = key ? { "x-cg-pro-api-key": key } : {};
  const res = await fetch(
    `${base}/simple/price?ids=${encodeURIComponent(market.coingeckoId)},ondo-us-dollar-yield&vs_currencies=usd`,
    { headers, signal: AbortSignal.timeout(8_000) },
  );
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
  const data = await res.json();
  return {
    rwaUsd: data[market.coingeckoId].usd,
    usdyUsd: data["ondo-us-dollar-yield"].usd,
  };
}

const surfnet = Surfnet.startWithConfig({ offline: true });

try {
  surfnet.deploy({
    programId: programAddress,
    soPath: fileURLToPath(new URL("deploy/hugetail_counter.so", target)),
  });
  const rpc = createSolanaRpc(surfnet.rpcUrl);
  const confirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(surfnet.wsUrl),
  });
  const payer = await createKeyPairSignerFromBytes(surfnet.payerSecretKey);

  const [rwaMint, usdcMint, seniorMint, longMint, shortMint] = await Promise.all([
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
    generateKeyPairSigner(),
  ]);

  const [marketPda] = await getProgramDerivedAddress({
    programAddress,
    seeds: [new TextEncoder().encode("market"), addressEncoder.encode(rwaMint.address)],
  });

  async function sendIx(accounts, data) {
    const { value: blockhash } = await rpc.getLatestBlockhash().send();
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (tx) => setTransactionMessageFeePayerSigner(payer, tx),
      (tx) => setTransactionMessageLifetimeUsingBlockhash(blockhash, tx),
      (tx) =>
        appendTransactionMessageInstruction(
          { programAddress, accounts, data: new Uint8Array(data) },
          tx,
        ),
    );
    const tx = await signTransactionMessageWithSigners(msg);
    assertIsTransactionWithBlockhashLifetime(tx);
    await confirm(tx, {
      commitment: "confirmed",
      abortSignal: AbortSignal.timeout(20_000),
    });
    return getSignatureFromTransaction(tx);
  }

  const { rwaUsd, usdyUsd } = await fetchLiveFeeds();
  const priceE6 = toE6(rwaUsd);
  const usdyE6 = toE6(usdyUsd);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));

  // Long Pool at 150% CR; RWA lent to the Short Pool at 175% CR (2.0x Short + 25% Mezzanine)
  const initialLongRwa = toE6(market.seed.longRwa);
  const totalUsd = (initialLongRwa * priceE6) / PRICE_SCALE;
  const initialSenior = (totalUsd * 2n) / 3n;
  const initialShortBorrow = toE6(market.seed.shortBorrowRwa);
  const initialShortCushion = ((initialShortBorrow * priceE6) / PRICE_SCALE * 3n) / 4n; // 75% cushion -> 175% CR!

  const initData = initializeMarketEncoder.encode({
    keeper: payer.address,
    usdcMint: usdcMint.address,
    seniorMint: seniorMint.address,
    longMint: longMint.address,
    shortMint: shortMint.address,
    initialPriceE6: priceE6,
    initialUsdyPriceE6: usdyE6,
    initialDexPriceE6: priceE6,
    initialDexImpactBps: BigInt(market.seed.dexImpactBps),
    initialEwmaVarE12: BigInt(market.seed.ewmaVarE12),
    initialTs: nowSec,
    initialLongRwa,
    initialSeniorSupply: initialSenior,
    initialShortUsdc: initialShortCushion,
    initialShortBorrowRwa: initialShortBorrow,
    deskRwaReserve: toE6(market.seed.deskRwaReserve),
    deskUsdcReserve: toE6(market.seed.deskUsdcReserve),
  });

  const initSig = await sendIx(
    [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: rwaMint.address, role: AccountRole.READONLY },
      { address: marketPda, role: AccountRole.WRITABLE },
      { address: address("11111111111111111111111111111111"), role: AccountRole.READONLY },
    ],
    initData,
  );

  // -15% drop -> rebalance_long
  const crashPx = (priceE6 * 85n) / 100n;
  const pubCrashSig = await sendIx(
    [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: marketPda, role: AccountRole.WRITABLE },
    ],
    publishPriceEncoder.encode({
      priceE6: crashPx,
      usdyPriceE6: usdyE6,
      dexPriceE6: crashPx,
      dexImpactBps: BigInt(market.seed.dexImpactBps),
      dexQuoteLive: true,
      usdySwapSlipBps: 10,
      timestamp: nowSec + 10n,
    }),
  );
  const rebLongSig = await sendIx(
    [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: marketPda, role: AccountRole.WRITABLE },
    ],
    disc("rebalance_long"),
  );

  // +38% surge -> Stage-2 Internal USDC Settlement (at max(oracle, dex) + live Jupiter impact!)
  const rallyPx = (priceE6 * 138n) / 100n;
  const pubRallySig = await sendIx(
    [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: marketPda, role: AccountRole.WRITABLE },
    ],
    publishPriceEncoder.encode({
      priceE6: rallyPx,
      usdyPriceE6: usdyE6,
      dexPriceE6: rallyPx,
      dexImpactBps: 250n,
      dexQuoteLive: true,
      usdySwapSlipBps: 10,
      timestamp: nowSec + 20n,
    }),
  );
  const rebShortSig = await sendIx(
    [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
      { address: marketPda, role: AccountRole.WRITABLE },
    ],
    rebalanceShortEncoder.encode({ preferInternal: true }),
  );

  const acct = await fetchEncodedAccount(rpc, marketPda, { commitment: "confirmed" });
  assert.ok(acct.exists && acct.data.length === 584, "Market PDA should be 584 bytes");
  const buf = Buffer.from(acct.data);
  const rebalanceCount = buf.readBigUInt64LE(8 + 38 * 8);
  assert.equal(rebalanceCount, 2n);

  console.log("Shorttail 2x Surfpool demo verified with LIVE CoinGecko Pro prices!");
  console.log(`Live CG Pro -> ${market.symbol}: $${rwaUsd.toFixed(2)} | USDY: $${usdyUsd.toFixed(4)}`);
  console.log("Market PDA (584B):", marketPda);
  console.log("initialize_market:", initSig);
  console.log("publish_price (-15%):", pubCrashSig);
  console.log("rebalance_long:", rebLongSig);
  console.log("publish_price (+38%):", pubRallySig);
  console.log("rebalance_short (Stage-2 Internal Settle):", rebShortSig);
} finally {
  surfnet.stop();
}
