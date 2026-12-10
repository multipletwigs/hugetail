// Launches tradable markets: initialises each market account at live prices, creates its USDC
// vault and tranche share mints, and fills the vault with fake USDC so sells can be paid out.
//
//   node scripts/launch-market.mjs --market <config.json> [--market <config.json> ...]
//        [--surfpool]   run on a throwaway local validator and check a buy/sell round trip
//        [--serve]      with --surfpool: keep the validator running for the API and web app
//
// Without --surfpool it targets SOLANA_RPC_URL (devnet by default) with the wallet at
// SOLANA_KEYPAIR_PATH (~/.config/solana/id.json), which becomes the market authority, the keeper
// and the fake-USDC mint authority. The program must already be deployed there.
//
// Each market account is the PDA of the config's mainnet mint, so launching is idempotent: a
// market that already exists is left alone. One fake-USDC mint is shared by every market on a
// cluster; its address is kept in .keys/usdc-<cluster>.json.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Surfnet } from "@solana/surfpool";
import { fetchSpotPrices } from "../../api/src/coingecko.ts";
import {
  MINT_SPACE,
  PROGRAM_ID,
  SHARE_DECIMALS,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  TRANCHES,
  ataOf,
  createAccountIx,
  createAtaIx,
  enableTradingIx,
  initializeMarketIx,
  initializeMintIx,
  marketAddresses,
  marketPda,
  mintToIx,
  tradeIx,
  transferSolIx,
} from "../../api/src/program.ts";
import { decodeMarketAccount } from "../../api/src/solana.ts";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const PRICE_SCALE = 1_000_000n;
const toE6 = (n) => BigInt(Math.round(n * 1_000_000));
const fmt = (e6) => (Number(e6) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });

const useSurfpool = process.argv.includes("--surfpool");
const serve = process.argv.includes("--serve");
const configPaths = process.argv.flatMap((arg, i, argv) =>
  arg === "--market" && argv[i + 1] ? [resolve(argv[i + 1])] : [],
);
if (configPaths.length === 0) {
  throw new Error("Missing --market <path to market config JSON>");
}
const configs = await Promise.all(
  configPaths.map(async (path) => JSON.parse(await readFile(path, "utf8"))),
);

const surfnet = useSurfpool ? Surfnet.startWithConfig({ offline: true }) : null;
const rpcUrl = surfnet
  ? surfnet.rpcUrl
  : (process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com");
const wsUrl = surfnet
  ? surfnet.wsUrl
  : (process.env.SOLANA_WS_URL ?? rpcUrl.replace(/^http/, "ws").replace(":8899", ":8900"));
const cluster = surfnet ? "surfpool" : new URL(rpcUrl).hostname.includes("devnet") ? "devnet" : "custom";
const keysDir = fileURLToPath(new URL("../.keys/", import.meta.url));

let keepRunning = false;
try {
  if (surfnet) {
    surfnet.deploy({
      programId: PROGRAM_ID,
      soPath: fileURLToPath(new URL("../target/deploy/hugetail_counter.so", import.meta.url)),
    });
  }
  const rpc = createSolanaRpc(rpcUrl);
  const confirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(wsUrl),
  });

  const keypairPath = (process.env.SOLANA_KEYPAIR_PATH ?? "~/.config/solana/id.json").replace(
    /^~/,
    homedir(),
  );
  const payer = await createKeyPairSignerFromBytes(
    surfnet
      ? surfnet.payerSecretKey
      : Uint8Array.from(JSON.parse(await readFile(keypairPath, "utf8"))),
  );

  async function send(instructions, feePayer = payer) {
    const { value: blockhash } = await rpc.getLatestBlockhash().send();
    const tx = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(feePayer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
      ),
    );
    assertIsTransactionWithBlockhashLifetime(tx);
    await confirm(tx, { commitment: "confirmed", abortSignal: AbortSignal.timeout(45_000) });
    return getSignatureFromTransaction(tx);
  }
  const exists = async (addr) =>
    (await rpc.getAccountInfo(addr, { encoding: "base64" }).send()).value !== null;
  const tokenBalance = async (account) =>
    (await exists(account))
      ? BigInt((await rpc.getTokenAccountBalance(account).send()).value.amount)
      : 0n;

  // These markets use fake USDC and a keeper-set price: never launch them on mainnet.
  if ((await rpc.getGenesisHash().send()) === MAINNET_GENESIS) {
    throw new Error(
      "SOLANA_RPC_URL points at mainnet. Set it to a devnet endpoint, e.g. https://api.devnet.solana.com",
    );
  }
  if (!(await exists(PROGRAM_ID))) {
    throw new Error(
      `Program ${PROGRAM_ID} is not deployed on ${rpcUrl}. Deploy it first (anchor deploy).`,
    );
  }
  console.log(`Cluster: ${cluster}   Authority / keeper: ${payer.address}`);

  // 1. The fake-USDC mint shared by every market on this cluster.
  await mkdir(keysDir, { recursive: true });
  const usdcFile = resolve(keysDir, `usdc-${cluster}.json`);
  let usdcMint;
  if (!surfnet && existsSync(usdcFile)) {
    usdcMint = address(JSON.parse(await readFile(usdcFile, "utf8")).mint);
  }
  if (!usdcMint || !(await exists(usdcMint))) {
    const mint = await generateKeyPairSigner();
    const lamports = await rpc.getMinimumBalanceForRentExemption(MINT_SPACE).send();
    await send([
      createAccountIx(payer, mint, lamports, MINT_SPACE, TOKEN_PROGRAM),
      initializeMintIx(mint.address, SHARE_DECIMALS, payer.address),
    ]);
    usdcMint = mint.address;
    await writeFile(
      usdcFile,
      JSON.stringify({ cluster, mint: usdcMint, mintAuthority: payer.address }, null, 2),
    );
    console.log(`Created fake USDC mint ${usdcMint}`);
  } else {
    console.log(`Using fake USDC mint ${usdcMint}`);
  }

  // 2. Each market: initialise at live prices, enable trading, fill the vault.
  const { rwaUsd, usdyUsd } = await fetchSpotPrices(configs.map((c) => c.coingeckoId));
  const launched = [];
  for (const cfg of configs) {
    const rwaMint = address(cfg.dex.mint);
    const market = await marketPda(rwaMint);
    const addrs = await marketAddresses(market);

    if (!(await exists(market))) {
      const priceE6 = toE6(rwaUsd.get(cfg.coingeckoId));
      // Long pool at 150% CR; the short pool borrows from it and posts a 75% cushion (175% CR).
      const initialLongRwa = toE6(cfg.seed.longRwa);
      const initialShortBorrowRwa = toE6(cfg.seed.shortBorrowRwa);
      await send([
        initializeMarketIx(payer, rwaMint, market, {
          keeper: payer.address,
          usdcMint,
          seniorMint: SYSTEM_PROGRAM,
          longMint: SYSTEM_PROGRAM,
          shortMint: SYSTEM_PROGRAM,
          initialPriceE6: priceE6,
          initialUsdyPriceE6: toE6(usdyUsd),
          initialDexPriceE6: priceE6,
          initialDexImpactBps: BigInt(cfg.seed.dexImpactBps),
          initialEwmaVarE12: BigInt(cfg.seed.ewmaVarE12),
          initialTs: BigInt(Math.floor(Date.now() / 1000)),
          initialLongRwa,
          initialSeniorSupply: (((initialLongRwa * priceE6) / PRICE_SCALE) * 2n) / 3n,
          initialShortUsdc: (((initialShortBorrowRwa * priceE6) / PRICE_SCALE) * 3n) / 4n,
          initialShortBorrowRwa,
          deskRwaReserve: toE6(cfg.seed.deskRwaReserve),
          deskUsdcReserve: toE6(cfg.seed.deskUsdcReserve),
        }),
      ]);
      console.log(`${cfg.symbol}: initialised market ${market} at $${fmt(priceE6)}`);
    } else {
      console.log(`${cfg.symbol}: market ${market} already exists`);
    }

    if (!(await exists(addrs.usdcVault))) {
      await send([enableTradingIx(payer, usdcMint, addrs)]);
      console.log(`${cfg.symbol}: trading enabled (vault ${addrs.usdcVault})`);
    }

    const target = toE6(cfg.seed.deskUsdcReserve);
    const held = await tokenBalance(addrs.usdcVault);
    if (held < target) {
      await send([mintToIx(usdcMint, addrs.usdcVault, payer, target - held)]);
      console.log(`${cfg.symbol}: vault filled to ${fmt(target)} fUSDC`);
    }
    launched.push({ cfg, addrs });
  }

  // 3. On Surfpool, prove the swap path: a fresh user buys and sells every tranche.
  if (surfnet) {
    const user = await generateKeyPairSigner();
    const userUsdc = await ataOf(user.address, usdcMint);
    const startUsdc = 10_000n * PRICE_SCALE;
    await send([
      transferSolIx(payer, user.address, 1_000_000_000n),
      createAtaIx(payer, userUsdc, user.address, usdcMint),
      mintToIx(usdcMint, userUsdc, payer, startUsdc),
    ]);

    for (const { cfg, addrs } of launched) {
      for (const tranche of TRANCHES) {
        const userShares = await ataOf(user.address, addrs.mints[tranche]);
        const spend = 1_000n * PRICE_SCALE;
        const before = await tokenBalance(userUsdc);
        await send(
          [
            createAtaIx(user, userShares, user.address, addrs.mints[tranche]),
            tradeIx({
              side: "buy",
              tranche,
              amount: spend,
              minOut: 1n,
              user,
              userUsdc,
              userShares,
              addresses: addrs,
            }),
          ],
          user,
        );
        const shares = await tokenBalance(userShares);
        assert.ok(shares > 0n, `${cfg.symbol} ${tranche}: buy minted no shares`);
        assert.equal(before - (await tokenBalance(userUsdc)), spend, "buy must take the USDC");

        await send(
          [
            tradeIx({
              side: "sell",
              tranche,
              amount: shares,
              minOut: 1n,
              user,
              userUsdc,
              userShares,
              addresses: addrs,
            }),
          ],
          user,
        );
        const back = (await tokenBalance(userUsdc)) - (before - spend);
        assert.equal(await tokenBalance(userShares), 0n, "sell must burn the shares");
        // A round trip at an unchanged price returns the stake less fees and rounding.
        assert.ok(
          back > (spend * 97n) / 100n && back <= spend,
          `${cfg.symbol} ${tranche}: round trip returned ${fmt(back)} of ${fmt(spend)}`,
        );
        console.log(
          `${cfg.symbol} ${tranche.padEnd(6)} buy $${fmt(spend)} -> ${fmt(shares)} shares -> sell -> $${fmt(back)}`,
        );
      }

      // A slippage floor above the fill must reject the trade.
      const userShares = await ataOf(user.address, addrs.mints.long);
      await assert.rejects(
        send(
          [
            tradeIx({
              side: "buy",
              tranche: "long",
              amount: 100n * PRICE_SCALE,
              minOut: 1_000_000n * PRICE_SCALE,
              user,
              userUsdc,
              userShares,
              addresses: addrs,
            }),
          ],
          user,
        ),
        "buy below the minimum output must fail",
      );

      const acct = await rpc.getAccountInfo(addrs.market, { encoding: "base64" }).send();
      const state = decodeMarketAccount(Buffer.from(acct.value.data[0], "base64"));
      assert.equal(state.usdcMint, usdcMint);
      assert.equal(state.mezzMint, addrs.mints.mezz);
    }
    console.log("Swap round trips verified on Surfpool.");
  }

  if (surfnet && serve) {
    const keeperFile = resolve(keysDir, "surfpool-keeper.json");
    await writeFile(keeperFile, JSON.stringify([...surfnet.payerSecretKey]), { mode: 0o600 });
    console.log("\nLocal validator is running. Start the API against it with:");
    console.log(`  SOLANA_RPC_URL=${rpcUrl} SOLANA_WS_URL=${wsUrl} KEEPER_KEYPAIR_PATH=${keeperFile}`);
    console.log("Press Ctrl+C to stop.");
    keepRunning = true;
    process.on("SIGINT", () => {
      surfnet.stop();
      process.exit(0);
    });
    setInterval(() => {}, 1 << 30);
  } else if (!surfnet) {
    console.log("\nStart the API on this cluster with the same SOLANA_RPC_URL and:");
    console.log(`  KEEPER_KEYPAIR_PATH=${keypairPath}`);
  }
} finally {
  if (!keepRunning) surfnet?.stop();
}
