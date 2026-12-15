// Controlled comparison of custody & event-driven atomic flash-cover keeper vs existing keeper.
// Node 24+. Run via:
//   pnpm sim:keeper --output=simulations/keeper-local.json
//   pnpm sim:keeper --live-fork --output=simulations/keeper-fork.json
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as kit from "@solana/kit";
import { Surfnet } from "@solana/surfpool";
import {
  PROGRAM_ID,
  ROUTE_DEX_COVER,
  ROUTE_INTERNAL_SETTLE,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  TRANCHES,
  ataOf,
  beginShortCoverIx,
  configPda,
  coverVaultAddresses,
  createAtaIx,
  enableTradingIx,
  finalizeShortCoverIx,
  initCoverVaultsIx,
  initializeConfigIx,
  initializeMarketIx,
  marketAddresses,
  marketPda,
  programDataAddress,
  tradeIx,
  transferTokenIx,
} from "../../api/src/program.ts";
import { tryCreateOnChainBridge } from "../../api/src/solana.ts";
import {
  MAINNET_USDC_MINT as USDC,
  setProgramAuthority,
} from "../../api/src/surfnet.ts";
import {
  computeLongRebalance,
  computeShortCoverTrigger,
  computeShortRebalance,
  longJuniorNavE6,
  mezzNavE6,
  rwaToUsd,
  seniorNavE6,
  shortJuniorEquityUsd,
  shortJuniorLeverageBps,
  shortJuniorNavE6,
} from "../../api/src/engine.ts";

const config = JSON.parse(
  await readFile(new URL("./markets/aaplx.json", import.meta.url)),
);
const STOCK = config.dex.mint;
const USDY = "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6";
const S = 1_000_000n;
const STOCK_DECIMALS = 8;
const RWA_RAW_PER_E6 = 100n; // 10^(8-6)
const EXISTING_PUBLISH_THROTTLE_SECS = 12;

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const so = await readFile(
  new URL("../target/deploy/hugetail.so", import.meta.url),
);

const LIVE_FORK = process.argv.includes("--live-fork");
const OUTPUT = process.argv
  .find((arg) => arg.startsWith("--output="))
  ?.slice(9);

const scale = (n) => BigInt(Math.round(n * Number(S)));
const usd = (raw) => Number(raw) / Number(S);
const amt = (shares, price) => (shares * price) / S;
const sumBig = (xs) => xs.reduce((a, b) => a + b, 0n);

// Identical starting wallet subscriptions across every scenario and treatment ($13,500 total).
const BUY_USD = { long: 3000, senior: 9000, short: 1050, mezz: 450 };
const POSITIONS = ["long", "senior", "short", "mezz"];
const SUPPLY_FIELD = {
  long: "longJuniorSupply",
  senior: "seniorSupply",
  short: "shortJuniorSupply",
  mezz: "shortMezzSupply",
};
const NAV_FN = {
  long: longJuniorNavE6,
  senior: seniorNavE6,
  short: shortJuniorNavE6,
  mezz: mezzNavE6,
};
const REDEEM_ORDER = [
  ["senior", 90],
  ["short", 100],
  ["mezz", 100],
  ["senior", 100],
  ["long", 100],
];

async function jupiter(path, body) {
  const key = process.env.JUPITER_API_KEY;
  const base = key ? "https://api.jup.ag" : "https://lite-api.jup.ag";
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(base + "/swap/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        ...(key && { "x-api-key": key }),
        "content-type": "application/json",
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt === 3)
      throw new Error(`Jupiter HTTP ${res.status}: ${await res.text()}`);
    await delay(2000 * (attempt + 1));
  }
}

const jupQuote = (inputMint, outputMint, amount, slippageBps = 150) =>
  jupiter(
    "quote?" +
      new URLSearchParams({
        inputMint,
        outputMint,
        amount: String(amount),
        slippageBps: String(slippageBps),
      }),
  );

function decodeJupIx(ix) {
  return {
    programAddress: kit.address(ix.programId),
    accounts: ix.accounts.map((a) => ({
      address: kit.address(a.pubkey),
      role:
        a.isSigner && a.isWritable
          ? kit.AccountRole.WRITABLE_SIGNER
          : a.isSigner
            ? kit.AccountRole.READONLY_SIGNER
            : a.isWritable
              ? kit.AccountRole.WRITABLE
              : kit.AccountRole.READONLY,
    })),
    data: new Uint8Array(Buffer.from(ix.data, "base64")),
  };
}

function token2022TransferChecked(from, to, owner, units) {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(units, 1);
  data[9] = STOCK_DECIMALS;
  return {
    programAddress: TOKEN_2022_PROGRAM,
    accounts: [
      { address: from, role: kit.AccountRole.WRITABLE },
      { address: STOCK, role: kit.AccountRole.READONLY },
      { address: to, role: kit.AccountRole.WRITABLE },
      { address: owner.address, role: kit.AccountRole.READONLY_SIGNER, signer: owner },
    ],
    data,
  };
}

function assetTransfer(mint, from, to, owner, units) {
  return mint === STOCK
    ? token2022TransferChecked(from, to, owner, units)
    : transferTokenIx(from, to, owner, units);
}

/** Controlled scenarios (prices as multipliers of opening price P0; local P0=$100, fork P0=live/1.6). */
const SCENARIOS = [
  {
    name: "gradual_rally",
    description: "Rally $100 -> $115 -> $125 -> $140 -> $160 with 3s steps & executable liquidity at every step",
    steps: [
      { factor: 1.15, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.25, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.40, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.60, dtSec: 3, impactBps: 100, dexLive: true, useLiveForkDex: true },
    ],
  },
  {
    name: "gradual_rally_slow",
    description: "Same rally $100 -> $115 -> $125 -> $140 -> $160 with 15s steps (both keepers see every price; isolates atomic vault hedging vs accounting-only cover)",
    steps: [
      { factor: 1.15, dtSec: 15, impactBps: 100, dexLive: true },
      { factor: 1.25, dtSec: 15, impactBps: 100, dexLive: true },
      { factor: 1.40, dtSec: 15, impactBps: 100, dexLive: true },
      { factor: 1.60, dtSec: 15, impactBps: 100, dexLive: true, useLiveForkDex: true },
    ],
  },
  {
    name: "direct_gap",
    description: "Direct gap $100 -> $160 with zero intermediate bids or offers (unavoidable gap loss test)",
    steps: [
      { factor: 1.60, dtSec: 15, impactBps: 100, dexLive: true, useLiveForkDex: true },
    ],
  },
  {
    name: "reversal_after_cover",
    description: "Rally $100 -> $115 -> $125 then full reversal back to $100 (measures whipsaw cost of fast covering)",
    steps: [
      { factor: 1.15, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.25, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.00, dtSec: 3, impactBps: 100, dexLive: true },
    ],
  },
  {
    name: "shallow_dex_partial",
    description: "Rally $100 -> $115 -> $125 -> $140 -> $160 with shallow DEX depth capped at 6 shares/fill (180 bps impact; triggers failed full attempt + partial retry)",
    steps: [
      { factor: 1.15, dtSec: 3, impactBps: 180, dexLive: true, maxDexFillRwa: 6n * S },
      { factor: 1.25, dtSec: 3, impactBps: 180, dexLive: true, maxDexFillRwa: 6n * S },
      { factor: 1.40, dtSec: 3, impactBps: 180, dexLive: true, maxDexFillRwa: 6n * S },
      { factor: 1.60, dtSec: 3, impactBps: 180, dexLive: true, maxDexFillRwa: 6n * S },
    ],
  },
  {
    name: "high_impact_internal_settle",
    description: "Rally $100 -> $115 -> $125 -> $140 -> $160 with 250 bps DEX impact (>200 bps threshold) routing through atomic Internal USDC Settlement into Long Pool usdc_vault",
    steps: [
      { factor: 1.15, dtSec: 3, impactBps: 250, dexLive: true },
      { factor: 1.25, dtSec: 3, impactBps: 250, dexLive: true },
      { factor: 1.40, dtSec: 3, impactBps: 250, dexLive: true },
      { factor: 1.60, dtSec: 3, impactBps: 250, dexLive: true },
    ],
  },
  {
    name: "failed_route_outage",
    description: "Rally $100 -> $115 -> $140 -> $160 where DEX route fails at $115 & $140 (price still published; debt intact until route recovers at $160)",
    steps: [
      { factor: 1.15, dtSec: 3, impactBps: 400, dexLive: false, forceRouteFail: true },
      { factor: 1.40, dtSec: 3, impactBps: 400, dexLive: false, forceRouteFail: true },
      { factor: 1.60, dtSec: 3, impactBps: 100, dexLive: true },
    ],
  },
  {
    name: "senior_redemption_stress",
    description: "Rally $100 -> $115 -> $125 -> $140 -> $160 with 90% Senior redemption requested mid-stress at $140",
    steps: [
      { factor: 1.15, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.25, dtSec: 3, impactBps: 100, dexLive: true },
      { factor: 1.40, dtSec: 3, impactBps: 100, dexLive: true, midStressSeniorRedeemPct: 90 },
      { factor: 1.60, dtSec: 3, impactBps: 100, dexLive: true },
    ],
  },
];

const TREATMENTS = [
  { id: "current_existing", custody: "current", keeper: "existing" },
  { id: "funded_existing", custody: "funded", keeper: "existing" },
  { id: "funded_event_atomic", custody: "funded", keeper: "event_atomic" },
];

async function runOne(scenario, treatment, refStockUsd, refUsdyUsd) {
  const funded = treatment.custody === "funded";
  const eventAtomic = treatment.keeper === "event_atomic";
  const fork = LIVE_FORK
    ? Surfnet.startWithConfig({
        offline: false,
        remoteRpcUrl:
          process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com",
      })
    : Surfnet.start();

  try {
    const startTimeMs = LIVE_FORK ? Date.now() + 60_000 : 1_800_000_000_000;
    let simTimeMs = startTimeMs;
    fork.timeTravelToTimestamp(simTimeMs);

    const rpc = kit.createSolanaRpc(fork.rpcUrl);
    const payer = await kit.createKeyPairSignerFromBytes(fork.payerSecretKey);
    const user = await kit.generateKeyPairSigner();
    const keeper2 = await kit.generateKeyPairSigner();
    const desk = await kit.generateKeyPairSigner();
    const maker = await kit.generateKeyPairSigner();

    // Scale opening price so terminal 1.60x lands on live mainnet Jupiter price on fork, or $100 locally.
    const terminalFactor = scenario.steps.at(-1).factor;
    const openingPx = scale(LIVE_FORK ? refStockUsd / terminalFactor : 100);
    const yieldPx = scale(refUsdyUsd);

    // Seed pool scaled for $100 opening price (32 RWA = $3,200; 12 lent = $1,200 debt; 175% Short CR = 2.0x lev).
    const initialRwa = LIVE_FORK ? 16n * S : 32n * S;
    const initialDebt = LIVE_FORK ? 6n * S : 12n * S;
    const initialShortMargin = (amt(initialDebt, openingPx) * 3n) / 4n;

    const accountData = async (keys) =>
      (
        await rpc.getMultipleAccounts(keys, { encoding: "base64" }).send()
      ).value.map((a) => a && Buffer.from(a.data[0], "base64"));

    async function balance(key) {
      return BigInt((await rpc.getTokenAccountBalance(key).send()).value.amount);
    }

    async function submit(tx) {
      const wire = kit.getBase64EncodedWireTransaction(tx);
      const sig = await rpc
        .sendTransaction(wire, { encoding: "base64", skipPreflight: false })
        .send();
      for (let i = 0; i < 90; i++) {
        const status = (await rpc.getSignatureStatuses([sig]).send()).value[0];
        if (status?.err) throw new Error(JSON.stringify(status.err));
        if (status) return sig;
        await delay(80);
      }
      throw new Error("Transaction confirmation timed out");
    }

    async function send(ixs, signer = payer, luts = undefined) {
      const { value: bh } = await rpc.getLatestBlockhash().send();
      let msg = kit.pipe(
        kit.createTransactionMessage({ version: 0 }),
        (m) => kit.setTransactionMessageFeePayerSigner(signer, m),
        (m) => kit.setTransactionMessageLifetimeUsingBlockhash(bh, m),
        (m) => kit.appendTransactionMessageInstructions(ixs, m),
      );
      if (luts && Object.keys(luts).length > 0) {
        msg = kit.compressTransactionMessageUsingAddressLookupTables(msg, luts);
      }
      return submit(await kit.signTransactionMessageWithSigners(msg));
    }

    async function fetchLookupTables(addresses) {
      if (!addresses || addresses.length === 0) return {};
      const tableKeys = addresses.map((a) => kit.address(a));
      const { value } = await rpc.getMultipleAccounts(tableKeys, { encoding: "base64" }).send();
      const map = {};
      for (let i = 0; i < tableKeys.length; i++) {
        const acct = value[i];
        if (!acct) continue;
        const buf = Buffer.from(acct.data[0], "base64");
        // ALT header is 56 bytes, followed by packed 32-byte addresses.
        const list = [];
        for (let off = 56; off + 32 <= buf.length; off += 32) {
          list.push(kit.getAddressDecoder().decode(buf.subarray(off, off + 32)));
        }
        map[tableKeys[i]] = list;
      }
      return map;
    }

    if (!LIVE_FORK) {
      for (const [mint, program, decimals] of [
        [STOCK, TOKEN_2022_PROGRAM, STOCK_DECIMALS],
        [USDY, TOKEN_PROGRAM, 6],
        [USDC, TOKEN_PROGRAM, 6],
      ]) {
        const data = Buffer.alloc(82);
        data[44] = decimals;
        data[45] = 1;
        fork.setAccount(mint, 2_000_000, data, program);
      }
    }

    fork.deploy({ programId: PROGRAM_ID, soBytes: so });
    await setProgramAuthority(fork.rpcUrl, PROGRAM_ID, payer.address);

    const cfgKey = await configPda();
    const market = await marketPda(STOCK);
    const addrs = await marketAddresses(market);
    const vaults = await coverVaultAddresses(market);

    await send([
      initializeConfigIx(payer, await programDataAddress(), cfgKey, payer.address),
    ]);
    await send([
      initializeMarketIx(payer, cfgKey, STOCK, market, {
        keeper: payer.address,
        usdcMint: USDC,
        seniorMint: SYSTEM_PROGRAM,
        longMint: SYSTEM_PROGRAM,
        shortMint: SYSTEM_PROGRAM,
        initialPriceE6: openingPx,
        initialUsdyPriceE6: yieldPx,
        initialDexPriceE6: openingPx,
        initialDexImpactBps: 100n,
        initialEwmaVarE12: 289_000_000n,
        initialTs: BigInt(Math.floor(simTimeMs / 1000)),
        initialLongRwa: initialRwa,
        initialSeniorSupply: 0n,
        initialShortUsdc: initialShortMargin,
        initialShortBorrowRwa: initialDebt,
        deskRwaReserve: 500n * S,
        deskUsdcReserve: 500_000n * S,
      }),
    ]);
    await send([enableTradingIx(payer, USDC, addrs)]);
    await send([
      initCoverVaultsIx({
        authority: payer,
        market,
        rwaMint: STOCK,
        usdyMint: USDY,
        vaults,
        rwaTokenProgram: TOKEN_2022_PROGRAM,
      }),
    ]);

    // Install fork-only custody delegate ONLY on the disposable fork for entry acquisition & terminal liquidation
    // (matching settlement.md). Atomic covers NEVER use delegates: `begin_short_cover` signs via Market PDA.
    async function installDelegate(tokenAcct, delegateAddr, allowance) {
      const acct = (await rpc.getAccountInfo(tokenAcct, { encoding: "base64" }).send()).value;
      const data = Buffer.from(acct.data[0], "base64");
      assert.ok(data.length >= 165);
      data.writeUInt32LE(1, 72);
      Buffer.from(kit.getAddressEncoder().encode(delegateAddr)).copy(data, 76);
      data.writeBigUInt64LE(allowance, 121);
      fork.setAccount(tokenAcct, Number(acct.lamports), data, acct.owner);
    }

    if (funded) {
      await installDelegate(addrs.usdcVault, desk.address, scale(13_500));
    }
    await installDelegate(vaults.rwaVault, desk.address, 10_000n * 100_000_000n);
    await installDelegate(vaults.usdyVault, desk.address, 10_000_000n * S);

    const bridge = await tryCreateOnChainBridge(
      { accountData, send, keeperAddress: payer.address },
      STOCK,
    );
    const seed = await bridge.fetchMarket();
    const seedSupply = Object.fromEntries(POSITIONS.map((t) => [t, seed[SUPPLY_FIELD[t]]]));

    const walletCash = await ataOf(user.address, USDC);
    const deskCash = await ataOf(desk.address, USDC);
    const keeperUsdy = await ataOf(payer.address, USDY);
    const keeper2Usdy = await ataOf(keeper2.address, USDY);
    const keeperStock = fork.getAta(payer.address, STOCK, TOKEN_2022_PROGRAM);
    const keeperUsdc = await ataOf(payer.address, USDC);

    fork.fundSolMany(
      [user, keeper2, desk, maker].map((s) => ({ address: s.address, lamports: 2_000_000_000 })),
    );
    fork.fundToken(user.address, USDC, Number(scale(13_500)));
    fork.fundToken(maker.address, STOCK, 500 * 1e8, TOKEN_2022_PROGRAM);
    fork.fundToken(maker.address, USDY, 200_000 * 1e6);
    fork.fundToken(maker.address, USDC, 200_000 * 1e6);

    const makerCash = fork.getAta(maker.address, USDC);
    const makerStock = fork.getAta(maker.address, STOCK, TOKEN_2022_PROGRAM);
    const makerUsdy = fork.getAta(maker.address, USDY);

    // Create ATAs and fund seed physical inventory directly into PDA `rwa_vault` and `usdy_vault`.
    await send([
      createAtaIx(payer, deskCash, desk.address, USDC),
      createAtaIx(payer, keeperUsdy, payer.address, USDY),
      createAtaIx(payer, keeper2Usdy, keeper2.address, USDY),
      createAtaIx(payer, keeperUsdc, payer.address, USDC),
    ]);
    // Also create keeperStock Token-2022 ATA via Surfpool funding 0 or 1 then clearing?
    fork.fundToken(payer.address, STOCK, 0, TOKEN_2022_PROGRAM);

    await send(
      [
        assetTransfer(STOCK, makerStock, vaults.rwaVault, maker, seed.longRwaSpot * RWA_RAW_PER_E6),
        transferTokenIx(makerUsdy, vaults.usdyVault, maker, seed.shortUsdyShares),
      ],
      payer,
    );
    const seedPhysicalStock = await balance(vaults.rwaVault);
    const seedPhysicalUsdy = await balance(vaults.usdyVault);
    assert.equal(seedPhysicalStock, seed.longRwaSpot * RWA_RAW_PER_E6);
    assert.equal(seedPhysicalUsdy, seed.shortUsdyShares);

    // Wallet subscribes identically ($3k long, $9k senior, $1,050 short, $450 Leveraged Earn = $13,500).
    const userShareAccts = {};
    function trade(t, side, amount) {
      return tradeIx({
        addresses: addrs,
        user,
        userUsdc: walletCash,
        userShares: userShareAccts[t],
        tranche: t,
        side,
        amount,
        minOut: 1n,
      });
    }
    for (const t of POSITIONS) {
      userShareAccts[t] = await ataOf(user.address, addrs.mints[t]);
      await send(
        [
          createAtaIx(user, userShareAccts[t], user.address, addrs.mints[t]),
          trade(t, "buy", scale(BUY_USD[t])),
        ],
        user,
      );
    }
    const userDeposits = await balance(addrs.usdcVault);
    assert.equal(userDeposits, scale(13_500));

    let spentAtEntry = 0n;
    if (funded) {
      const m = await bridge.fetchMarket();
      const stockTarget = m.longRwaSpot * RWA_RAW_PER_E6 - seedPhysicalStock;
      const usdyTarget = m.shortUsdyShares - seedPhysicalUsdy;
      const entryCost = (sRaw, uRaw) =>
        (((sRaw * openingPx) / 100_000_000n + amt(uRaw, yieldPx)) * 10_050n) / 10_000n;
      const quoted = entryCost(stockTarget, usdyTarget);
      const budget = quoted < userDeposits ? quoted : userDeposits;
      const stockBought = (stockTarget * budget) / quoted;
      const usdyBought = (usdyTarget * budget) / quoted;
      spentAtEntry = entryCost(stockBought, usdyBought);
      await send([
        transferTokenIx(addrs.usdcVault, makerCash, desk, spentAtEntry),
        assetTransfer(STOCK, makerStock, vaults.rwaVault, maker, stockBought),
        transferTokenIx(makerUsdy, vaults.usdyVault, maker, usdyBought),
      ]);
    }

    const coverLogs = [];
    const liquidationFills = [];
    const redemptionTrades = [];
    let raceVerified = false;
    let staleCacheVerified = false;

    async function snapshot(label) {
      const m = await bridge.fetchMarket();
      assert.equal(m.longRwaLent, m.shortRwaDebt, "lent stock must equal short debt");
      const byTranche = {};
      for (const t of TRANCHES) {
        const issued = BigInt((await rpc.getTokenSupply(addrs.mints[t]).send()).value.amount);
        assert.equal(await balance(userShareAccts[t]), issued);
        assert.equal(m[SUPPLY_FIELD[t]], issued + seedSupply[t]);
        const navPx = NAV_FN[t](m);
        byTranche[t] = {
          navUsd: usd(navPx),
          issuedShares: usd(issued),
          seedShares: usd(seedSupply[t]),
          issuedClaimUsd: usd(amt(issued, navPx)),
          seedClaimUsd: usd(amt(seedSupply[t], navPx)),
        };
      }
      const allClaims = sumBig(POSITIONS.map((t) => amt(m[SUPPLY_FIELD[t]], NAV_FN[t](m))));
      const vaultUsdc = await balance(addrs.usdcVault);
      const vaultRwa = await balance(vaults.rwaVault);
      const vaultUsdy = await balance(vaults.usdyVault);
      const paidUsdc = await balance(walletCash);
      const totalAssetsMark =
        vaultUsdc +
        (vaultRwa * m.oraclePriceE6) / 100_000_000n +
        amt(vaultUsdy, m.usdyPriceE6);
      return {
        label,
        oracleUsd: usd(m.oraclePriceE6),
        shortDebtRwa: usd(m.shortRwaDebt),
        longSpotRwa: usd(m.longRwaSpot),
        longBufferUsd: usd(m.longUsdcBuffer),
        shortUsdyShares: usd(m.shortUsdyShares),
        shortJrLev: Number(shortJuniorLeverageBps(m)) / 10_000,
        shortJrEqUsd: usd(shortJuniorEquityUsd(m)),
        vaultUsdcUsd: usd(vaultUsdc),
        vaultRwaShares: Number(vaultRwa) / 1e8,
        vaultUsdyShares: usd(vaultUsdy),
        paidToWalletUsd: usd(paidUsdc),
        allClaimsUsd: usd(allClaims),
        totalAssetsMarkUsd: usd(totalAssetsMark),
        assetsLessClaimsUsd: usd(totalAssetsMark - allClaims),
        byTranche,
      };
    }

    const opening = await snapshot("opening");

    async function attemptRedeem(t, pct, phase) {
      const sharesBefore = await balance(userShareAccts[t]);
      const shares = (sharesBefore * BigInt(pct)) / 100n;
      if (shares === 0n) return;
      const cashBefore = await balance(walletCash);
      let status = "paid";
      let sig;
      try {
        sig = await send([trade(t, "sell", shares)], user);
      } catch (err) {
        const detail = [err.message, ...(err.context?.logs ?? [])].join(" ");
        const match = detail.match(/custom program error: 0x([a-f0-9]+)/i);
        const code = match
          ? parseInt(match[1], 16)
          : Number(detail.match(/"Custom"\s*:\s*(\d+)/)?.[1]);
        const labels = {
          6006: "collateral gate",
          6007: "insufficient liquidity",
          6018: "below minimum",
        };
        status = labels[code] ?? `error:${code || "unknown"}`;
      }
      const paid = (await balance(walletCash)) - cashBefore;
      redemptionTrades.push({
        phase,
        tranche: t,
        shares: usd(shares),
        status,
        paidUsd: usd(paid),
        ...(sig && { sig }),
      });
    }

    // Execute one atomic flash cover (DEX or Internal USDC Settle) in a SINGLE Solana transaction.
    async function executeAtomicCover(step, observedAtMs, detectedAtMs) {
      const mBefore = await bridge.fetchMarket();
      const trigger = computeShortCoverTrigger(mBefore);
      if (!trigger) return null;

      const debtBefore = mBefore.shortRwaDebt;
      const usdyBefore = await balance(vaults.usdyVault);
      const rwaBefore = await balance(vaults.rwaVault);
      const usdcBefore = await balance(addrs.usdcVault);

      // Venue outage simulation: route fails cleanly, leaving debt intact!
      if (step.forceRouteFail) {
        const submittedAtMs = Date.now();
        let failed = false;
        try {
          const proposed = trigger.maxRwaToCover;
          const budget = usdyBefore < 10_000n * S ? usdyBefore : 10_000n * S;
          // Attempt DEX cover where swap delivers 0 RWA -> reverts atomically!
          await send([
            beginShortCoverIx({
              keeper: payer,
              market,
              vaults,
              usdcVault: addrs.usdcVault,
              keeperUsdy,
              proposedRwa: proposed,
              maxUsdySpend: budget,
              minOut: proposed,
              routeKind: ROUTE_DEX_COVER,
            }),
            finalizeShortCoverIx({ keeper: payer, market, vaults, usdcVault: addrs.usdcVault }),
          ]);
        } catch {
          failed = true;
        }
        const confirmedAtMs = Date.now();
        assert.ok(failed, "forced venue failure must revert atomic cover");
        const mAfter = await bridge.fetchMarket();
        assert.equal(mAfter.shortRwaDebt, debtBefore, "failed swap must leave debt intact");
        assert.equal(await balance(vaults.usdyVault), usdyBefore, "failed swap must leave usdy_vault intact");
        coverLogs.push({
          stepFactor: step.factor,
          priceSource: LIVE_FORK ? "fixture_step_on_fork" : "fixture_price",
          fillSource: "failed_route_reverted",
          route: "dex",
          outcome: "failed_swap_debt_intact",
          debtBeforeRwa: usd(debtBefore),
          debtAfterRwa: usd(mAfter.shortRwaDebt),
          filledRwa: 0,
          actualFillPriceUsd: null,
          executionCostUsd: 0,
          latencyMs: {
            observedAtMs,
            detectedAtMs,
            submittedAtMs,
            confirmedAtMs,
            detectMs: Math.max(0, detectedAtMs - observedAtMs),
            submitMs: Math.max(0, submittedAtMs - detectedAtMs),
            confirmMs: Math.max(0, confirmedAtMs - submittedAtMs),
            totalMs: Math.max(0, confirmedAtMs - observedAtMs),
          },
        });
        return null;
      }

      // Live mainnet-fork atomic Jupiter cover on the terminal step (when price matches live fork pools)!
      if (LIVE_FORK && step.useLiveForkDex) {
        const proposed = trigger.maxRwaToCover;
        const maxRwaRaw = proposed * RWA_RAW_PER_E6;
        const estUsdy =
          (((rwaToUsd(proposed, mBefore.oraclePriceE6) * 10_050n) / 10_000n) * S) /
          mBefore.usdyPriceE6;
        let usdyIn = estUsdy < usdyBefore ? estUsdy : usdyBefore;
        let q = await jupQuote(USDY, STOCK, usdyIn, 200);
        // If ExactIn quote would over-deliver past remaining debt, scale USDY input down so actual
        // shares returned stay <= short_rwa_debt while keeping vault-to-book accounting exact 1:1.
        if (BigInt(q.outAmount) > maxRwaRaw) {
          usdyIn = (usdyIn * maxRwaRaw * 9_950n) / (BigInt(q.outAmount) * 10_000n);
          q = await jupQuote(USDY, STOCK, usdyIn, 200);
        }
        const minOutE6 = BigInt(q.otherAmountThreshold) / RWA_RAW_PER_E6 - 1n;
        const swapIxs = await jupiter("swap-instructions", {
          quoteResponse: q,
          userPublicKey: payer.address,
          destinationTokenAccount: vaults.rwaVault,
          wrapAndUnwrapSol: false,
          dynamicComputeUnitLimit: false,
        });
        const luts = await fetchLookupTables(swapIxs.addressLookupTableAddresses);
        const ixs = [
          ...(swapIxs.computeBudgetInstructions ?? []).map(decodeJupIx),
          beginShortCoverIx({
            keeper: payer,
            market,
            vaults,
            usdcVault: addrs.usdcVault,
            keeperUsdy,
            proposedRwa: proposed,
            maxUsdySpend: usdyIn,
            minOut: minOutE6 > 0n ? minOutE6 : 1n,
            routeKind: ROUTE_DEX_COVER,
          }),
          ...(swapIxs.setupInstructions ?? []).map(decodeJupIx),
          decodeJupIx(swapIxs.swapInstruction),
          ...(swapIxs.cleanupInstruction ? [decodeJupIx(swapIxs.cleanupInstruction)] : []),
          finalizeShortCoverIx({ keeper: payer, market, vaults, usdcVault: addrs.usdcVault }),
        ];
        const submittedAtMs = Date.now();
        const sig = await send(ixs, payer, luts);
        const confirmedAtMs = Date.now();
        const mAfter = await bridge.fetchMarket();
        const actualRwaE6 = debtBefore - mAfter.shortRwaDebt;
        const actualUsdySpent = usdyBefore - (await balance(vaults.usdyVault));
        const spendUsd = amt(actualUsdySpent, mBefore.usdyPriceE6);
        const markUsd = rwaToUsd(actualRwaE6, mBefore.oraclePriceE6);
        const execCost = spendUsd > markUsd ? spendUsd - markUsd : 0n;
        const fillPx = actualRwaE6 > 0n ? (Number(spendUsd) / Number(actualRwaE6)) : 0;
        const entry = {
          stepFactor: step.factor,
          priceSource: "live_jupiter_quote",
          fillSource: "executed_mainnet_fork_jupiter_atomic_tx",
          route: "dex_jupiter",
          jupRoutePlan: q.routePlan.map((l) => l.swapInfo.label),
          jupQuoteSlot: q.contextSlot,
          outcome: "filled",
          debtBeforeRwa: usd(debtBefore),
          debtAfterRwa: usd(mAfter.shortRwaDebt),
          filledRwa: usd(actualRwaE6),
          usdySpent: usd(actualUsdySpent),
          actualFillPriceUsd: fillPx,
          executionCostUsd: usd(execCost),
          sig,
          latencyMs: {
            observedAtMs,
            detectedAtMs,
            submittedAtMs,
            confirmedAtMs,
            detectMs: Math.max(0, detectedAtMs - observedAtMs),
            submitMs: Math.max(0, submittedAtMs - detectedAtMs),
            confirmMs: Math.max(0, confirmedAtMs - submittedAtMs),
            totalMs: Math.max(0, confirmedAtMs - observedAtMs),
          },
        };
        coverLogs.push(entry);
        return entry;
      }

      // Deterministic fixture venue fill (used in local SVM and at intermediate fixture prices on fork).
      // Tests shallow liquidity: if full proposed size exceeds venue max fill, first full attempt fails
      // and keeper retries with available partial fill (or internal settle when impact > 200 bps)!
      const preferInternal = step.impactBps > 200 && trigger.internalAllowed;
      const routeKind = preferInternal ? ROUTE_INTERNAL_SETTLE : ROUTE_DEX_COVER;

      if (routeKind === ROUTE_INTERNAL_SETTLE) {
        const proposed = trigger.maxRwaToCover;
        const principal = rwaToUsd(proposed, trigger.settlePxE6);
        const compUsdc = (principal * (10_000n + trigger.feeBps)) / 10_000n + 20n;
        const usdyNeeded =
          ((compUsdc * S * (10_000n + BigInt(mBefore.usdySwapSlipBps))) /
            (mBefore.usdyPriceE6 * 10_000n)) +
          20n;
        const actualUsdy = usdyNeeded < usdyBefore ? usdyNeeded : usdyBefore;
        const actualCompUsdc =
          actualUsdy === usdyNeeded
            ? compUsdc
            : (amt(actualUsdy, mBefore.usdyPriceE6) * 10_000n) /
              (10_000n + BigInt(mBefore.usdySwapSlipBps));
        const submittedAtMs = Date.now();
        const sig = await send([
          beginShortCoverIx({
            keeper: payer,
            market,
            vaults,
            usdcVault: addrs.usdcVault,
            keeperUsdy,
            proposedRwa: proposed,
            maxUsdySpend: actualUsdy,
            minOut: actualCompUsdc - 10n,
            routeKind: ROUTE_INTERNAL_SETTLE,
          }),
          transferTokenIx(keeperUsdy, makerUsdy, payer, actualUsdy),
          transferTokenIx(makerCash, addrs.usdcVault, maker, actualCompUsdc),
          finalizeShortCoverIx({ keeper: payer, market, vaults, usdcVault: addrs.usdcVault }),
        ]);
        const confirmedAtMs = Date.now();
        const mAfter = await bridge.fetchMarket();
        const usdcDelivered = (await balance(addrs.usdcVault)) - usdcBefore;
        assert.equal(usdcDelivered, actualCompUsdc, "internal settlement USDC must land in usdc_vault");
        assert.equal(
          mAfter.longUsdcBuffer - mBefore.longUsdcBuffer,
          usdcDelivered,
          "long_usdc_buffer must reflect exact USDC compensation",
        );
        const filledRwa = debtBefore - mAfter.shortRwaDebt;
        const spendUsd = amt(actualUsdy, mBefore.usdyPriceE6);
        const markUsd = rwaToUsd(filledRwa, mBefore.oraclePriceE6);
        const entry = {
          stepFactor: step.factor,
          priceSource: "fixture_price",
          fillSource: "fixture_internal_usdc_settle_atomic_tx",
          route: "internal_settle",
          outcome: "filled",
          debtBeforeRwa: usd(debtBefore),
          debtAfterRwa: usd(mAfter.shortRwaDebt),
          filledRwa: usd(filledRwa),
          usdySpent: usd(actualUsdy),
          usdcCompensationToLongVault: usd(usdcDelivered),
          actualFillPriceUsd: filledRwa > 0n ? Number(spendUsd) / Number(filledRwa) : 0,
          executionCostUsd: usd(spendUsd > markUsd ? spendUsd - markUsd : 0n),
          sig,
          latencyMs: {
            observedAtMs,
            detectedAtMs,
            submittedAtMs,
            confirmedAtMs,
            detectMs: Math.max(0, detectedAtMs - observedAtMs),
            submitMs: Math.max(0, submittedAtMs - detectedAtMs),
            confirmMs: Math.max(0, confirmedAtMs - submittedAtMs),
            totalMs: Math.max(0, confirmedAtMs - observedAtMs),
          },
        };
        coverLogs.push(entry);
        return entry;
      }

      // DEX Cover via funded fixture maker: if venue depth caps fill size, first attempt reverts & retries partial!
      const cap = step.maxDexFillRwa ?? trigger.maxRwaToCover;
      const attempts = trigger.maxRwaToCover > cap ? [trigger.maxRwaToCover, cap] : [trigger.maxRwaToCover];
      let attemptNum = 0;
      for (const propRwa of attempts) {
        attemptNum += 1;
        const actualFillRwa = propRwa <= cap ? propRwa : cap;
        // Real venue ask = oracle * (1 + impactBps/10000); USDY->USDC adds usdySwapSlipBps
        const fillUsd =
          (rwaToUsd(actualFillRwa, mBefore.oraclePriceE6) * (10_000n + BigInt(step.impactBps))) /
          10_000n;
        const usdyCost =
          ((fillUsd * S * (10_000n + BigInt(mBefore.usdySwapSlipBps))) /
            (mBefore.usdyPriceE6 * 10_000n)) +
          10n;
        const maxUsdyBudget = usdyCost + 5n * S < usdyBefore ? usdyCost + 5n * S : usdyBefore;
        const spendUsdy = usdyCost < maxUsdyBudget ? usdyCost : maxUsdyBudget;
        const refundUsdy = maxUsdyBudget - spendUsdy;
        const submittedAtMs = Date.now();
        try {
          const ixs = [
            beginShortCoverIx({
              keeper: payer,
              market,
              vaults,
              usdcVault: addrs.usdcVault,
              keeperUsdy,
              proposedRwa: propRwa,
              maxUsdySpend: maxUsdyBudget,
              minOut: propRwa, // requires full proposed size on attempt 1 -> forces retry on shallow depth!
              routeKind: ROUTE_DEX_COVER,
            }),
            transferTokenIx(keeperUsdy, makerUsdy, payer, spendUsdy),
            ...(refundUsdy > 0n
              ? [transferTokenIx(keeperUsdy, vaults.usdyVault, payer, refundUsdy)]
              : []),
            assetTransfer(
              STOCK,
              makerStock,
              vaults.rwaVault,
              maker,
              actualFillRwa * RWA_RAW_PER_E6,
            ),
            finalizeShortCoverIx({ keeper: payer, market, vaults, usdcVault: addrs.usdcVault }),
          ];
          const sig = await send(ixs, payer);
          const confirmedAtMs = Date.now();
          const mAfter = await bridge.fetchMarket();
          assert.equal(
            (await balance(vaults.rwaVault)) - rwaBefore,
            actualFillRwa * RWA_RAW_PER_E6,
          );
          const filledRwa = debtBefore - mAfter.shortRwaDebt;
          assert.equal(filledRwa, actualFillRwa, "debt must drop strictly by shares returned");
          const actualUsdySpent = usdyBefore - (await balance(vaults.usdyVault));
          assert.equal(actualUsdySpent, spendUsdy);
          const spendUsd = amt(actualUsdySpent, mBefore.usdyPriceE6);
          const markUsd = rwaToUsd(filledRwa, mBefore.oraclePriceE6);
          const entry = {
            stepFactor: step.factor,
            priceSource: LIVE_FORK ? "fixture_intermediate_on_fork" : "fixture_price",
            fillSource: "fixture_maker_atomic_tx",
            route: "dex_fixture",
            outcome: attemptNum > 1 ? "retried_partial_fill" : "filled",
            attempts: attemptNum,
            debtBeforeRwa: usd(debtBefore),
            debtAfterRwa: usd(mAfter.shortRwaDebt),
            filledRwa: usd(filledRwa),
            usdySpent: usd(actualUsdySpent),
            actualFillPriceUsd: Number(spendUsd) / Number(filledRwa),
            executionCostUsd: usd(spendUsd > markUsd ? spendUsd - markUsd : 0n),
            sig,
            latencyMs: {
              observedAtMs,
              detectedAtMs,
              submittedAtMs,
              confirmedAtMs,
              detectMs: Math.max(0, detectedAtMs - observedAtMs),
              submitMs: Math.max(0, submittedAtMs - detectedAtMs),
              confirmMs: Math.max(0, confirmedAtMs - submittedAtMs),
              totalMs: Math.max(0, confirmedAtMs - observedAtMs),
            },
          };
          coverLogs.push(entry);

          // Once per gradual_rally run, verify competing Keeper 2 racing on the same trigger fails cleanly!
          if (!raceVerified && scenario.name === "gradual_rally") {
            let raceRejected = false;
            try {
              await send(
                [
                  beginShortCoverIx({
                    keeper: keeper2,
                    market,
                    vaults,
                    usdcVault: addrs.usdcVault,
                    keeperUsdy: keeper2Usdy,
                    proposedRwa: S,
                    maxUsdySpend: 200n * S,
                    minOut: S,
                    routeKind: ROUTE_DEX_COVER,
                  }),
                  finalizeShortCoverIx({
                    keeper: keeper2,
                    market,
                    vaults,
                    usdcVault: addrs.usdcVault,
                  }),
                ],
                keeper2,
              );
            } catch {
              raceRejected = true;
            }
            assert.ok(raceRejected, "competing keeper on already-covered trigger must revert");
            raceVerified = true;
          }
          return entry;
        } catch {
          // Verify failed attempt left debt & vaults 100% untouched before retrying partial size.
          const mCheck = await bridge.fetchMarket();
          assert.equal(mCheck.shortRwaDebt, debtBefore);
          assert.equal(await balance(vaults.usdyVault), usdyBefore);
        }
      }
      return null;
    }

    // Track last publish time so existing keeper obeys ONCHAIN_PUBLISH_SECS = 12s while event keeper reacts immediately!
    let lastExistingPublishSec = Math.floor(simTimeMs / 1000);
    let lastStepPublished = false;

    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i];
      const isLast = i === scenario.steps.length - 1;
      simTimeMs += step.dtSec * 1000;
      fork.timeTravelToTimestamp(simTimeMs);
      const obsSec = Math.floor(simTimeMs / 1000);
      const observedAtMs = Date.now();
      const px = (openingPx * BigInt(Math.round(step.factor * 10_000))) / 10_000n;

      // Existing keeper obeys ONCHAIN_PUBLISH_SECS (12s) throttle — only publishes when >= 12s elapsed
      // (or on the final observation once its next poll lands after the move finishes).
      const shouldPublish = eventAtomic
        ? true
        : obsSec - lastExistingPublishSec >= EXISTING_PUBLISH_THROTTLE_SECS || isLast;

      if (shouldPublish) {
        // Ensure chain time is fresh when existing keeper finally wakes up on the last step.
        const pubSec = obsSec > lastExistingPublishSec ? obsSec : lastExistingPublishSec + 1;
        await bridge.publishPrice(
          px,
          yieldPx,
          step.dexLive ? px : 0n,
          BigInt(step.impactBps),
          step.dexLive,
          10,
          BigInt(pubSec),
        );
        lastExistingPublishSec = pubSec;
        lastStepPublished = true;

        // Verify once that repeatedly publishing the SAME cached timestamp is rejected on-chain!
        if (!staleCacheVerified && eventAtomic && i === 0) {
          let cachedRejected = false;
          try {
            await bridge.publishPrice(
              px,
              yieldPx,
              step.dexLive ? px : 0n,
              BigInt(step.impactBps),
              step.dexLive,
              10,
              BigInt(pubSec),
            );
          } catch {
            cachedRejected = true;
          }
          assert.ok(cachedRejected, "re-publishing cached timestamp must fail on-chain");
          staleCacheVerified = true;
        }

        const mNow = await bridge.fetchMarket();
        const longPlan = computeLongRebalance(mNow);
        if (longPlan.kind !== "none") await bridge.rebalanceLong();

        if (eventAtomic) {
          const detectedAtMs = Date.now();
          // On shallow liquidity, run one atomic cover per step (the real available liquidity for that tick).
          await executeAtomicCover(step, observedAtMs, detectedAtMs);
        } else {
          // Existing keeper: accounting-only `rebalance_short` (zero vault tokens moved!).
          const preferInternal = step.impactBps > 200;
          const mPre = await bridge.fetchMarket();
          const plan = computeShortRebalance(mPre, preferInternal);
          if (plan.kind !== "none") {
            const submittedAtMs = Date.now();
            const sig = await bridge.rebalanceShort(preferInternal);
            const confirmedAtMs = Date.now();
            const mAfter = await bridge.fetchMarket();
            const covered =
              mPre.shortRwaDebt > mAfter.shortRwaDebt
                ? mPre.shortRwaDebt - mAfter.shortRwaDebt
                : 0n;
            coverLogs.push({
              stepFactor: step.factor,
              priceSource: "fixture_price",
              fillSource: "accounting_only_rebalance_short_no_tokens_moved",
              route: plan.kind,
              outcome: "accounting_only",
              debtBeforeRwa: usd(mPre.shortRwaDebt),
              debtAfterRwa: usd(mAfter.shortRwaDebt),
              filledRwa: usd(covered),
              actualFillPriceUsd: usd(mPre.oraclePriceE6),
              executionCostUsd: 0,
              sig,
              latencyMs: {
                observedAtMs,
                detectedAtMs: observedAtMs,
                submittedAtMs,
                confirmedAtMs,
                detectMs: 0,
                submitMs: Math.max(0, submittedAtMs - observedAtMs),
                confirmMs: Math.max(0, confirmedAtMs - submittedAtMs),
                totalMs: Math.max(0, confirmedAtMs - observedAtMs),
              },
            });
          }
        }
      }

      // Mid-stress Senior redemption test (at $140 before final $160 leg).
      if (step.midStressSeniorRedeemPct) {
        await attemptRedeem("senior", step.midStressSeniorRedeemPct, "mid_stress_vault_only");
      }
    }
    assert.ok(lastStepPublished);

    const postStress = await snapshot("post_stress_before_redemption");

    // Step A: Attempt wallet redemptions against vault USDC only.
    for (const [t, pct] of REDEEM_ORDER) {
      await attemptRedeem(t, pct, "vault_only");
    }
    const postVaultOnly = await snapshot("after_vault_only_redemptions");

    // Step B: Liquidate remaining physical RWA & USDY vault inventory into `usdc_vault` and retry redemptions.
    if (funded || LIVE_FORK) {
      for (const [mint, vaultKey, label] of [
        [STOCK, vaults.rwaVault, "AAPLx"],
        [USDY, vaults.usdyVault, "USDY"],
      ]) {
        const amount = await balance(vaultKey);
        if (amount === 0n) continue;
        if (!LIVE_FORK) {
          const m = await bridge.fetchMarket();
          const marked =
            mint === STOCK
              ? (amount * m.oraclePriceE6) / 100_000_000n
              : amt(amount, m.usdyPriceE6);
          const exitImpact = mint === STOCK ? (scenario.steps.at(-1).impactBps ?? 100) : 10;
          const proceeds = (marked * BigInt(10_000 - exitImpact)) / 10_000n;
          const dest = mint === STOCK ? makerStock : makerUsdy;
          const sig = await send([
            assetTransfer(mint, vaultKey, dest, desk, amount),
            transferTokenIx(makerCash, addrs.usdcVault, maker, proceeds),
          ]);
          liquidationFills.push({
            asset: label,
            fillSource: "fixture_maker_exit",
            amountRaw: String(amount),
            actualUsdcRaw: String(proceeds),
            impactBps: exitImpact,
            sig,
          });
        } else {
          // Real mainnet-fork Jupiter swap of vault inventory -> USDC -> usdc_vault!
          const deskAsset =
            mint === STOCK
              ? fork.getAta(desk.address, STOCK, TOKEN_2022_PROGRAM)
              : fork.getAta(desk.address, USDY);
          if (mint === STOCK) fork.fundToken(desk.address, STOCK, 0, TOKEN_2022_PROGRAM);
          else await send([createAtaIx(payer, deskAsset, desk.address, USDY)]);
          await send([assetTransfer(mint, vaultKey, deskAsset, desk, amount)]);
          const execJupLiquidation = async (extraParams = {}) => {
            const q = await jupiter(
              "quote?" +
                new URLSearchParams({
                  inputMint: mint,
                  outputMint: USDC,
                  amount: String(amount),
                  slippageBps: "150",
                  ...extraParams,
                }),
            );
            const swap = await jupiter("swap", {
              quoteResponse: q,
              userPublicKey: desk.address,
              prioritizationFeeLamports: 0,
              dynamicComputeUnitLimit: false,
            });
            const tx = kit
              .getTransactionDecoder()
              .decode(Buffer.from(swap.swapTransaction, "base64"));
            const msg = kit
              .getCompiledTransactionMessageDecoder()
              .decode(tx.messageBytes);
            const bh = (await rpc.getLatestBlockhash().send()).value;
            const messageBytes = kit
              .getCompiledTransactionMessageEncoder()
              .encode({ ...msg, lifetimeToken: bh.blockhash });
            const before = await balance(deskCash);
            const sig = await submit(
              await kit.signTransaction([desk.keyPair], { ...tx, messageBytes }),
            );
            const received = (await balance(deskCash)) - before;
            assert.ok(received >= BigInt(q.otherAmountThreshold));
            return { q, sig, received };
          };
          let liq;
          try {
            liq = await execJupLiquidation();
          } catch {
            // If our own earlier fork buy shifted an Orca Whirlpool tick array away from mainnet's quote,
            // re-quote excluding Whirlpool so the fork exit settles cleanly on Raydium/Meteora!
            liq = await execJupLiquidation({ excludeDexes: "Whirlpool" });
          }
          const { q, sig, received } = liq;
          await send([transferTokenIx(deskCash, addrs.usdcVault, desk, received)], desk);
          liquidationFills.push({
            asset: label,
            fillSource: "executed_mainnet_fork_jupiter_exit",
            amountRaw: String(amount),
            quotedUsdcRaw: q.outAmount,
            minimumUsdcRaw: q.otherAmountThreshold,
            actualUsdcRaw: String(received),
            slot: q.contextSlot,
            route: q.routePlan.map((l) => l.swapInfo.label),
            sig,
          });
        }
      }
      for (const [t, pct] of REDEEM_ORDER) {
        await attemptRedeem(t, pct, "after_liquidation");
      }
      for (const t of ["senior", "short", "mezz", "long"]) {
        await attemptRedeem(t, 100, "retry");
      }
    }

    const ending = await snapshot("ending");

    const openWalletClaimsUsd = Object.values(ending.byTranche).reduce(
      (s, x) => s + x.issuedClaimUsd,
      0,
    );
    const seedClaimsUsd = Object.values(ending.byTranche).reduce(
      (s, x) => s + x.seedClaimUsd,
      0,
    );
    const shortJrLossPct =
      ((postStress.byTranche.short.navUsd - opening.byTranche.short.navUsd) /
        opening.byTranche.short.navUsd) *
      100;
    const mezzLossPct =
      ((postStress.byTranche.mezz.navUsd - opening.byTranche.mezz.navUsd) /
        opening.byTranche.mezz.navUsd) *
      100;

    return {
      scenario: scenario.name,
      treatment: treatment.id,
      custody: treatment.custody,
      keeper: treatment.keeper,
      openingStockUsd: usd(openingPx),
      openingUsdyUsd: usd(yieldPx),
      raceVerified,
      staleCacheVerified,
      opening,
      covers: coverLogs,
      postStress,
      postVaultOnly,
      redemptionTrades,
      liquidationFills,
      ending,
      summary: {
        coversExecuted: coverLogs.filter((c) => c.filledRwa > 0).length,
        totalCoveredRwa: coverLogs.reduce((s, c) => s + c.filledRwa, 0),
        totalCoverExecCostUsd: coverLogs.reduce((s, c) => s + c.executionCostUsd, 0),
        shortDebtStartRwa: opening.shortDebtRwa,
        shortDebtEndRwa: postStress.shortDebtRwa,
        shortJrNavAfterStress: postStress.byTranche.short.navUsd,
        shortJrLossPct,
        mezzNavAfterStress: postStress.byTranche.mezz.navUsd,
        mezzLossPct,
        cashPaidToWalletUsd: ending.paidToWalletUsd,
        openWalletClaimsUsd,
        remainingSeedClaimsUsd: seedClaimsUsd,
        endingVaultUsdcUsd: ending.vaultUsdcUsd,
        assetsLessAllClaimsUsd: ending.assetsLessClaimsUsd,
      },
    };
  } finally {
    fork.stop();
  }
}

let refStock = 100;
let refUsdy = 1.15;
let liveQuotes = null;
if (LIVE_FORK) {
  const qStock = await jupQuote(STOCK, USDC, 100_000_000n, 100);
  const qUsdy = await jupQuote(USDY, USDC, S, 100);
  refStock = usd(BigInt(qStock.outAmount));
  refUsdy = usd(BigInt(qUsdy.outAmount));
  liveQuotes = {
    source: "live_jupiter_quote",
    aaplxBidUsd: refStock,
    aaplxSlot: qStock.contextSlot,
    usdyBidUsd: refUsdy,
    usdySlot: qUsdy.contextSlot,
  };
}

const scenariosToRun = LIVE_FORK
  ? SCENARIOS.filter((s) => s.name === "gradual_rally" || s.name === "direct_gap")
  : SCENARIOS;

const report = {
  mode: LIVE_FORK
    ? "isolated mainnet forks with live Jupiter quotes & executed fork fills"
    : "deterministic local SVM with fixture prices & maker liquidity",
  programSha256: createHash("sha256").update(so).digest("hex"),
  runAt: new Date().toISOString(),
  liveQuotes,
  results: [],
};

for (const sc of scenariosToRun) {
  for (const tr of TREATMENTS) {
    const res = await runOne(sc, tr, refStock, refUsdy);
    report.results.push(res);
    const s = res.summary;
    console.log(
      `${sc.name.padEnd(24)} | ${tr.id.padEnd(20)} | debt ${s.shortDebtStartRwa.toFixed(1)}->${s.shortDebtEndRwa.toFixed(2)} | jr ${s.shortJrNavAfterStress.toFixed(3)} (${s.shortJrLossPct.toFixed(1)}%) | Leveraged Earn ${s.mezzNavAfterStress.toFixed(3)} (${s.mezzLossPct.toFixed(1)}%) | execCost $${s.totalCoverExecCostUsd.toFixed(2)} | paid $${s.cashPaidToWalletUsd.toFixed(2)} | cov $${s.assetsLessAllClaimsUsd.toFixed(2)} | open $${s.openWalletClaimsUsd.toFixed(2)}`,
    );
  }
}

if (OUTPUT) {
  await writeFile(OUTPUT, JSON.stringify(report, null, 2) + "\n");
  console.log("Wrote", OUTPUT);
}
