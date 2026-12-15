// Launches tradable markets: initialises each market account at live prices, creates its USDC
// vault and tranche share mints, and fills the vault with fake USDC so sells can be paid out.
//
//   node scripts/launch-market.mjs --market <config.json> [--market <config.json> ...]
//        [--surfpool]   run on a throwaway embedded mainnet fork and check a buy/sell round trip
//        [--serve]      with --surfpool: keep the validator running for the API and web app
//        [--fork]       run on a Surfpool mainnet fork (`pnpm fork`) with real USDC
//
// Without --surfpool or --fork it targets SOLANA_RPC_URL (devnet by default) with the wallet at
// SOLANA_KEYPAIR_PATH (~/.config/solana/id.json), which becomes the market authority, the keeper
// and the fake-USDC mint authority. The program must already be deployed there.
//
// With --fork it targets FORK_RPC_URL (http://127.0.0.1:8899), a running Surfpool fork of mainnet.
// It deploys the program if missing, uses a local authority/keeper key (.keys/fork-authority.json)
// and settles in mainnet USDC, funded with Surfpool cheatcodes since real USDC cannot be minted.
//
// Each market account is the PDA of the config's mainnet mint, so launching is idempotent: a
// market that already exists is left alone. One fake-USDC mint is shared by every market on a
// cluster; its address is kept in .keys/usdc-<cluster>.json.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  getAddressDecoder,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Surfnet } from "@solana/surfpool";
import { marketConfigPaths } from "../../api/src/marketConfig.ts";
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
  configPda,
  initializeConfigIx,
  initializeMarketIx,
  programDataAddress,
  initializeMintIx,
  marketAddresses,
  marketPda,
  mintToIx,
  tradeIx,
  transferSolIx,
  transferTokenIx,
} from "../../api/src/program.ts";
import { decodeMarketAccount } from "../../api/src/solana.ts";
import {
  MAINNET_GENESIS,
  MAINNET_USDC_MINT,
  cloneProgram,
  isSurfnet,
  setLamports,
  setProgramAuthority,
  setTokenBalance,
} from "../../api/src/surfnet.ts";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const PRICE_SCALE = 1_000_000n;
const toE6 = (n) => BigInt(Math.round(n * 1_000_000));
const fmt = (e6) => (Number(e6) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });

const useSurfpool = process.argv.includes("--surfpool");
const serve = process.argv.includes("--serve");
const useFork = process.argv.includes("--fork");
const devnet = process.argv.includes("--devnet");
if (devnet && (useFork || useSurfpool)) throw new Error("Choose only one network");
if (useFork && useSurfpool) throw new Error("Pass --surfpool or --fork, not both");
const configPaths = process.argv.flatMap((arg, i, argv) =>
  arg === "--market" && argv[i + 1] ? [resolve(argv[i + 1])] : [],
);
if (process.argv.includes("--defaults")) {
  if (!useFork && !useSurfpool && !devnet) throw new Error("Specify the network for --defaults");
  if (configPaths.length) throw new Error("Choose --defaults or explicit --market paths");
  configPaths.push(...marketConfigPaths(resolve(import.meta.dirname, "../../..")));
}
if (configPaths.length === 0) {
  throw new Error("Missing --market <path to market config JSON>");
}
const configs = await Promise.all(
  configPaths.map(async (path) => JSON.parse(await readFile(path, "utf8"))),
);

// The market's RWA must be a real mint, so even the throwaway validator forks mainnet.
const surfnet = useSurfpool
  ? Surfnet.startWithConfig({
      offline: false,
      remoteRpcUrl: process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com",
    })
  : null;
const rpcUrl = surfnet
  ? surfnet.rpcUrl
  : useFork
    ? (process.env.FORK_RPC_URL ?? "http://127.0.0.1:8899")
    : (process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com");
const wsUrl = surfnet
  ? surfnet.wsUrl
  : useFork
    ? rpcUrl.replace(/^http/, "ws").replace(":8899", ":8900")
    : (process.env.SOLANA_WS_URL ?? rpcUrl.replace(/^http/, "ws").replace(":8899", ":8900"));
const cluster = surfnet
  ? "surfpool"
  : useFork
    ? "mainnet-fork"
    : new URL(rpcUrl).hostname.includes("devnet")
      ? "devnet"
      : "custom";
const keysDir = fileURLToPath(new URL("../.keys/", import.meta.url));
const soPath = fileURLToPath(new URL("../target/deploy/hugetail.so", import.meta.url));
const programKeypairPath = fileURLToPath(
  new URL("../target/deploy/hugetail-keypair.json", import.meta.url),
);

let keepRunning = false;
try {
  if (surfnet) {
    surfnet.deploy({ programId: PROGRAM_ID, soPath });
  }
  const rpc = createSolanaRpc(rpcUrl);
  const confirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(wsUrl),
  });

  await mkdir(keysDir, { recursive: true });
  const keypairPath = useFork
    ? resolve(keysDir, "fork-authority.json")
    : (process.env.SOLANA_KEYPAIR_PATH ?? "~/.config/solana/id.json").replace(/^~/, homedir());
  if (useFork && !existsSync(keypairPath)) {
    const fresh = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", fresh.privateKey));
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", fresh.publicKey));
    await writeFile(keypairPath, JSON.stringify([...pkcs8.slice(-32), ...raw]), { mode: 0o600 });
  }
  const payer = await createKeyPairSignerFromBytes(
    surfnet
      ? surfnet.payerSecretKey
      : Uint8Array.from(JSON.parse(await readFile(keypairPath, "utf8"))),
  );
  const keeper = devnet
    ? await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(await readFile(resolve(keysDir, "devnet-keeper.json"), "utf8"))))
    : payer;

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
    (await rpc.getAccountInfo(addr, { encoding: "base64", commitment: "confirmed" }).send()).value !== null;
  const tokenBalance = async (account) =>
    (await exists(account))
      ? BigInt((await rpc.getTokenAccountBalance(account, { commitment: "confirmed" }).send()).value.amount)
      : 0n;

  // These markets use test USDC and a keeper-set price: never launch them on mainnet. A Surfpool
  // fork reports mainnet's genesis hash too, but answers Surfpool's own RPC methods.
  const genesis = await rpc.getGenesisHash().send();
  if (devnet && (cluster !== "devnet" || genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" ||
      PROGRAM_ID !== "EU3PMsPthMybn8zjZQh9CwsyK9GapPLcj6J1JfvSwebz")) {
    throw new Error("Expected the Hugetail demo program on Solana devnet");
  }
  const onMainnetGenesis = genesis === MAINNET_GENESIS;
  if (useFork) {
    if (!(await isSurfnet(rpcUrl))) {
      throw new Error(`${rpcUrl} is not a Surfpool instance. Start the fork first: pnpm fork`);
    }
    if (!onMainnetGenesis) {
      throw new Error(`${rpcUrl} is not a fork of mainnet. Start it with: pnpm fork`);
    }
    // The fork's SOL is free: keep the authority well funded for fees and rent.
    await setLamports(rpcUrl, payer.address, 100_000_000_000n);
    // Deploy, or upgrade to the latest build: the fork is ours, so it always runs current code.
    {
      execFileSync(
        "solana",
        [
          "program", "deploy", soPath,
          "--program-id", programKeypairPath,
          "--keypair", keypairPath,
          "--url", rpcUrl,
          "--use-rpc",
        ],
        { stdio: "inherit" },
      );
      // The keypair for PROGRAM_ID is not in the repo, so a new checkout builds with a random one.
      // Copy the program to the address it was compiled for.
      const deployed = await createKeyPairSignerFromBytes(
        Uint8Array.from(JSON.parse(await readFile(programKeypairPath, "utf8"))),
      );
      if (deployed.address !== PROGRAM_ID) {
        await cloneProgram(rpcUrl, deployed.address, PROGRAM_ID);
        console.log(`Copied the program from ${deployed.address} to ${PROGRAM_ID}`);
      }
    }
  } else if (onMainnetGenesis && !surfnet) {
    throw new Error(
      "SOLANA_RPC_URL points at mainnet. Set it to a devnet endpoint, e.g. https://api.devnet.solana.com",
    );
  }
  if (!(await exists(PROGRAM_ID))) {
    throw new Error(
      `Program ${PROGRAM_ID} is not deployed on ${rpcUrl}. Deploy it first (anchor deploy).`,
    );
  }
  console.log(`Cluster: ${cluster}   Authority: ${payer.address}   Keeper: ${keeper.address}`);

  // 0. The config naming the admin who may create markets. Only the program's upgrade authority
  // can create it, so on Surfpool make sure that is this wallet before trying.
  const config = await configPda();
  if (!(await exists(config))) {
    if (surfnet || useFork) await setProgramAuthority(rpcUrl, PROGRAM_ID, payer.address);
    await send([initializeConfigIx(payer, await programDataAddress(), config, payer.address)]);
    console.log(`Created config ${config} with admin ${payer.address}`);
  } else {
    const raw = (await rpc.getAccountInfo(config, { encoding: "base64" }).send()).value;
    const admin = getAddressDecoder().decode(Buffer.from(raw.data[0], "base64"), 8);
    if (admin !== payer.address) {
      throw new Error(`Only the admin ${admin} can create markets; this wallet is ${payer.address}`);
    }
  }

  // 1. The settlement mint: mainnet USDC on a fork, otherwise a fake-USDC mint shared by every
  // market on this cluster.
  const usdcFile = resolve(keysDir, devnet ? `usdc-${PROGRAM_ID}.json` : `usdc-${cluster}.json`);
  let usdcMint;
  if (useFork) {
    usdcMint = address(MAINNET_USDC_MINT);
    console.log(`Using mainnet USDC ${usdcMint}`);
  } else if (!surfnet && existsSync(usdcFile)) {
    usdcMint = address(JSON.parse(await readFile(usdcFile, "utf8")).mint);
  }
  if (useFork) {
    // Mainnet USDC: never replaced by a fake mint.
  } else if (!usdcMint || !(await exists(usdcMint))) {
    const mint = await generateKeyPairSigner();
    const lamports = await rpc.getMinimumBalanceForRentExemption(MINT_SPACE).send();
    await send([
      createAccountIx(payer, mint, lamports, MINT_SPACE, TOKEN_PROGRAM),
      initializeMintIx(mint.address, SHARE_DECIMALS, keeper.address),
    ]);
    usdcMint = mint.address;
    await writeFile(
      usdcFile,
      JSON.stringify({ cluster, mint: usdcMint, mintAuthority: keeper.address }, null, 2),
    );
    console.log(`Created fake USDC mint ${usdcMint}`);
  } else {
    console.log(`Using fake USDC mint ${usdcMint}`);
  }

  // 2. Each market: initialise at live prices, enable trading, fill the vault.
  const { rwaUsd, usdyUsd } = await fetchSpotPrices(configs.map((c) => c.coingeckoId));
  // Mainnet xStock addresses remain the DEX price sources. Devnet uses separate SPL test mints.
  const manifestFile = resolve(import.meta.dirname, "../devnet.json");
  const manifest = devnet && existsSync(manifestFile)
    ? JSON.parse(await readFile(manifestFile, "utf8"))
    : { program: PROGRAM_ID, keeper: keeper.address, usdcMint, markets: {} };
  if (manifest.program !== PROGRAM_ID || manifest.keeper !== keeper.address || manifest.usdcMint !== usdcMint) {
    throw new Error("Devnet manifest does not match this launch");
  }
  const launched = [];
  for (const cfg of configs) {
    if (devnet && !manifest.markets[cfg.symbol]) {
      const mint = await generateKeyPairSigner();
      const rent = await rpc.getMinimumBalanceForRentExemption(MINT_SPACE).send();
      await send([
        createAccountIx(payer, mint, rent, MINT_SPACE, TOKEN_PROGRAM),
        initializeMintIx(mint.address, cfg.dex.decimals, payer.address),
      ]);
      manifest.markets[cfg.symbol] = { mint: mint.address, market: await marketPda(mint.address) };
      await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
    }
    const rwaMint = address(devnet ? manifest.markets[cfg.symbol].mint : cfg.dex.mint);
    const market = await marketPda(rwaMint);
    const addrs = await marketAddresses(market);

    const fresh = !(await exists(market));
    if (fresh) {
      const priceE6 = toE6(rwaUsd.get(cfg.coingeckoId));
      // Long pool at 150% CR; the short pool borrows from it and posts a 75% cushion (175% CR).
      const initialLongRwa = toE6(cfg.seed.longRwa);
      const initialShortBorrowRwa = toE6(cfg.seed.shortBorrowRwa);
      await send([
        initializeMarketIx(payer, config, rwaMint, market, {
          keeper: keeper.address,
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
      if (useFork) {
        // The vault is a program-owned account, so fund the authority and transfer from it.
        const payerUsdc = await ataOf(payer.address, usdcMint);
        const deficit = target - held;
        await setTokenBalance(rpcUrl, payer.address, usdcMint, (await tokenBalance(payerUsdc)) + deficit);
        await send([transferTokenIx(payerUsdc, addrs.usdcVault, payer, deficit)]);
      } else {
        await send([mintToIx(usdcMint, addrs.usdcVault, keeper, target - held)]);
      }
      console.log(`${cfg.symbol}: vault filled to ${fmt(target)} ${useFork ? "USDC" : "fUSDC"}`);
    }
    launched.push({ cfg, addrs, fresh });
  }

  // 3. On Surfpool, prove the swap path: a fresh user buys and sells every tranche.
  if (surfnet || useFork) {
    const user = await generateKeyPairSigner();
    const userUsdc = await ataOf(user.address, usdcMint);
    const startUsdc = 10_000n * PRICE_SCALE;
    if (useFork) {
      await setLamports(rpcUrl, user.address, 1_000_000_000n);
      await setTokenBalance(rpcUrl, user.address, usdcMint, startUsdc);
    } else {
      await send([
        transferSolIx(payer, user.address, 1_000_000_000n),
        createAtaIx(payer, userUsdc, user.address, usdcMint),
        mintToIx(usdcMint, userUsdc, payer, startUsdc),
      ]);
    }

    for (const { cfg, addrs, fresh } of launched) {
      // A market from an earlier run is priced at the keeper's last publish, which the program
      // rejects as stale once the keeper has been stopped for a minute; only check new markets.
      if (!fresh) {
        console.log(`${cfg.symbol}: existing market, round trip skipped`);
        continue;
      }
      async function roundTrip(tranche, spend) {
        const userShares = await ataOf(user.address, addrs.mints[tranche]);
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

        // Seeded pools start at the collateral target. Open short demand first
        // and redeem Earn before closing the short. At 1.5x this opens ~$125.
        if (tranche === "short") await roundTrip("mezz", 100n * PRICE_SCALE);
        const beforeSale = await tokenBalance(userUsdc);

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
        const back = (await tokenBalance(userUsdc)) - beforeSale;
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

      for (const tranche of TRANCHES) {
        if (tranche !== "mezz") await roundTrip(tranche, 1_000n * PRICE_SCALE);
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
    const checked = launched.filter((l) => l.fresh).length;
    if (checked > 0) console.log(`Swap round trips verified on ${checked} new market(s).`);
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
  } else if (useFork) {
    console.log("\nStart the API against the fork with:");
    console.log(`  SOLANA_RPC_URL=${rpcUrl} KEEPER_KEYPAIR_PATH=${keypairPath}`);
  } else if (!surfnet) {
    console.log("\nStart the API on this cluster with the same SOLANA_RPC_URL and:");
    console.log(`  KEEPER_KEYPAIR_PATH=${devnet ? resolve(keysDir, "devnet-keeper.json") : keypairPath}`);
  }
} finally {
  if (!keepRunning) surfnet?.stop();
}
