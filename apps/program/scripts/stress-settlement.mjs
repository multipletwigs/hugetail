// Fund disposable accounts once, then measure every payout from SPL account deltas.
// Node 24+. Build the on-chain program before running (pnpm sim:settlement).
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
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  TRANCHES,
  ataOf,
  configPda,
  createAtaIx,
  enableTradingIx,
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
  computeShortRebalance,
  longJuniorNavE6,
  shortJuniorNavE6,
  seniorNavE6,
  mezzNavE6,
} from "../../api/src/engine.ts";

const config = JSON.parse(
  await readFile(new URL("./markets/aaplx.json", import.meta.url)),
);
const stock = config.dex.mint;
const usdy = "A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6";
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const S = 1_000_000n;
const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const so = await readFile(
  new URL("../target/deploy/hugetail.so", import.meta.url),
);
const backed = process.argv.includes("--live-fork");
const output = process.argv
  .find((arg) => arg.startsWith("--output="))
  ?.slice(9);
const scale = (n) => BigInt(Math.round(n * Number(S)));
const usd = (raw) => Number(raw) / Number(S);
const buyUsd = { long: 3000, senior: 9000, short: 1050, mezz: 450 };
const positions = ["long", "senior", "short", "mezz"];
const supply = {
  long: "longJuniorSupply",
  senior: "seniorSupply",
  short: "shortJuniorSupply",
  mezz: "shortMezzSupply",
};
const nav = {
  long: longJuniorNavE6,
  senior: seniorNavE6,
  short: shortJuniorNavE6,
  mezz: mezzNavE6,
};
const amountOf = (shares, price) => (shares * price) / S;
const total = (values) => values.reduce((a, b) => a + b, 0n);
const paths = [
  { name: "flat", path: [1] },
  { name: "down20", path: [0.8] },
  { name: "down45", path: [0.55] },
  { name: "up30", path: [1.3] },
  { name: "up60", path: [1.6] },
  { name: "up80-thin", path: [1.8], impact: 400 },
  { name: "whipsaw", path: [0.72, 1.12, 0.85, 1.3, 1], impact: 300 },
  { name: "usdy-down10", path: [1], usdyFactor: 0.9 },
  { name: "gap100-depeg", path: [2], usdyFactor: 0.9, impact: 800 },
  { name: "venue-outage", path: [1.3], noBids: true, impact: 400 },
];
const orders = {
  seniorFirst: [
    ["senior", 90],
    ["short", 100],
    ["mezz", 100],
    ["senior", 100],
    ["long", 100],
  ],
  juniorsFirst: [
    ["long", 100],
    ["short", 100],
    ["mezz", 100],
    ["senior", 90],
    ["senior", 100],
  ],
};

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
      throw new Error("Jupiter HTTP " + res.status);
    await delay(2000 * (attempt + 1));
  }
}
const quote = (mint, amount) =>
  jupiter(
    "quote?" +
      new URLSearchParams({
        inputMint: mint,
        outputMint: USDC,
        amount: String(amount),
        slippageBps: "100",
      }),
  );

async function run(spec, order, referenceStock, referenceUsdy, policy) {
  const allocated = policy !== "current";
  const lossReserve = policy === "buy inventory + reserve" ? scale(1350) : 0n;
  const fork = backed
    ? Surfnet.startWithConfig({
        offline: false,
        remoteRpcUrl:
          process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com",
      })
    : Surfnet.start();
  try {
    // Upstream CLMM accounts load lazily and can be newer than the fork clock.
    // Set the clock before initializing the market and publishing its observations.
    const startTimeMs = backed ? Date.now() + 60_000 : 1_800_000_000_000;
    fork.timeTravelToTimestamp(startTimeMs);
    const rpc = kit.createSolanaRpc(fork.rpcUrl);
    const payer = await kit.createKeyPairSignerFromBytes(fork.payerSecretKey);
    const user = await kit.generateKeyPairSigner();
    const desk = await kit.generateKeyPairSigner();
    const maker = await kit.generateKeyPairSigner();
    let spentAtEntry = 0n;
    let entryFill;
    const fills = [];
    const trades = [];
    const ticks = [];
    const openingPx = scale(
      backed ? referenceStock / spec.path.at(-1) : referenceStock,
    );
    const yieldPx = scale(
      backed ? referenceUsdy / (spec.usdyFactor ?? 1) : referenceUsdy,
    );
    const debt = 6n * S,
      initialRwa = 16n * S;
    const margin = (amountOf(debt, openingPx) * 3n) / 4n;
    const accountData = async (keys) =>
      (
        await rpc.getMultipleAccounts(keys, { encoding: "base64" }).send()
      ).value.map((a) => a && Buffer.from(a.data[0], "base64"));
    async function balance(key) {
      return BigInt(
        (await rpc.getTokenAccountBalance(key).send()).value.amount,
      );
    }
    async function submit(tx) {
      const wire = kit.getBase64EncodedWireTransaction(tx);
      const sig = await rpc
        .sendTransaction(wire, { encoding: "base64", skipPreflight: false })
        .send();
      for (let i = 0; i < 75; i++) {
        const status = (await rpc.getSignatureStatuses([sig]).send()).value[0];
        if (status?.err) throw new Error(JSON.stringify(status.err));
        if (status) return sig;
        await delay(100);
      }
      throw new Error("Fork transaction confirmation timed out");
    }
    async function send(ixs, signer = payer) {
      const { value: bh } = await rpc.getLatestBlockhash().send();
      const msg = kit.pipe(
        kit.createTransactionMessage({ version: 0 }),
        (m) => kit.setTransactionMessageFeePayerSigner(signer, m),
        (m) => kit.setTransactionMessageLifetimeUsingBlockhash(bh, m),
        (m) => kit.appendTransactionMessageInstructions(ixs, m),
      );
      return submit(await kit.signTransactionMessageWithSigners(msg));
    }
    if (!backed) {
      for (const [mint, program, decimals] of [
        [stock, token2022, 8],
        [usdy, TOKEN_PROGRAM, 6],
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
    const configKey = await configPda();
    const market = await marketPda(stock);
    const addrs = await marketAddresses(market);
    await send([
      initializeConfigIx(
        payer,
        await programDataAddress(),
        configKey,
        payer.address,
      ),
    ]);
    await send([
      initializeMarketIx(payer, configKey, stock, market, {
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
        initialTs: 1_800_000_000n,
        initialLongRwa: initialRwa,
        initialSeniorSupply: 0n,
        initialShortUsdc: margin,
        initialShortBorrowRwa: debt,
        deskRwaReserve: 500n * S,
        deskUsdcReserve: 500_000n * S,
      }),
    ]);
    await send([enableTradingIx(payer, USDC, addrs)]);
    if (allocated) {
      // Counterfactual custody adapter, installed only on this disposable fork at genesis.
      // Give the desk a one-time SPL spend allowance equal to the subscriptions. The vault
      // remains PDA-owned. Every subsequent debit requires a signed token instruction.
      const acct = (
        await rpc.getAccountInfo(addrs.usdcVault, { encoding: "base64" }).send()
      ).value;
      const data = Buffer.from(acct.data[0], "base64");
      assert.equal(data.length, 165);
      data.writeUInt32LE(1, 72);
      Buffer.from(kit.getAddressEncoder().encode(desk.address)).copy(data, 76);
      data.writeBigUInt64LE(scale(13500), 121);
      fork.setAccount(addrs.usdcVault, Number(acct.lamports), data, acct.owner);
    }
    const bridge = await tryCreateOnChainBridge(
      { accountData, send, keeperAddress: payer.address },
      stock,
    );
    const seed = await bridge.fetchMarket();
    const seedSupply = Object.fromEntries(
      positions.map((t) => [t, seed[supply[t]]]),
    );
    const walletCash = await ataOf(user.address, USDC);
    const deskCash = await ataOf(desk.address, USDC);
    const stockAccount = fork.getAta(desk.address, stock, token2022);
    const usdyAccount = fork.getAta(desk.address, usdy);
    fork.fundSolMany(
      [user, desk, maker].map((s) => ({
        address: s.address,
        lamports: 2_000_000_000,
      })),
    );
    fork.fundToken(user.address, USDC, Number(scale(13500)));
    fork.fundToken(
      desk.address,
      stock,
      Number(seed.longRwaSpot * 100n),
      token2022,
    );
    fork.fundToken(desk.address, usdy, Number(seed.shortUsdyShares));
    await send([createAtaIx(payer, deskCash, desk.address, USDC)]);
    const initialStock = await balance(stockAccount);
    const initialUsdy = await balance(usdyAccount);
    assert.equal(initialStock, seed.longRwaSpot * 100n);
    assert.equal(initialUsdy, seed.shortUsdyShares);
    assert.equal(await balance(addrs.usdcVault), 0n);
    const makerCash = fork.getAta(maker.address, USDC);
    const makerStock = fork.getAta(maker.address, stock, token2022);
    const makerUsdy = fork.getAta(maker.address, usdy);
    if (allocated) {
      fork.fundToken(maker.address, stock, 100 * 1e8, token2022);
      fork.fundToken(maker.address, usdy, 40_000 * 1e6);
      fork.fundToken(maker.address, USDC, 100_000 * 1e6);
    }
    function assetTransfer(mint, from, to, owner, units) {
      const ix = transferTokenIx(from, to, owner, units);
      if (mint !== stock) return ix;
      // Token-2022 TransferChecked includes the stock mint and its eight decimals.
      const data = Buffer.alloc(10);
      data[0] = 12;
      data.writeBigUInt64LE(units, 1);
      data[9] = 8;
      return {
        ...ix,
        programAddress: token2022,
        accounts: [
          ix.accounts[0],
          { address: stock, role: kit.AccountRole.READONLY },
          ...ix.accounts.slice(1),
        ],
        data,
      };
    }
    const accounts = {};
    function trade(t, side, amount) {
      return tradeIx({
        addresses: addrs,
        user,
        userUsdc: walletCash,
        userShares: accounts[t],
        tranche: t,
        side,
        amount,
        minOut: 1n,
      });
    }
    for (const t of positions) {
      accounts[t] = await ataOf(user.address, addrs.mints[t]);
      const cashBefore = await balance(addrs.usdcVault);
      await send(
        [
          createAtaIx(user, accounts[t], user.address, addrs.mints[t]),
          trade(t, "buy", scale(buyUsd[t])),
        ],
        user,
      );
      assert.equal(
        (await balance(addrs.usdcVault)) - cashBefore,
        scale(buyUsd[t]),
      );
      assert.ok((await balance(accounts[t])) > 0n);
    }
    assert.equal(await balance(walletCash), 0n);
    const userDeposits = await balance(addrs.usdcVault);
    if (allocated) {
      const m = await bridge.fetchMarket();
      const stockTarget = m.longRwaSpot * 100n - initialStock;
      const usdyTarget = m.shortUsdyShares - initialUsdy;
      assert.ok(stockTarget > 0n && usdyTarget > 0n);
      const cost = (stockRaw, usdyRaw) =>
        (((stockRaw * openingPx) / 100_000_000n + amountOf(usdyRaw, yieldPx)) *
          10050n) /
        10000n;
      const quoted = cost(stockTarget, usdyTarget);
      const budget = quoted < userDeposits ? quoted : userDeposits;
      const stockBought = (stockTarget * budget) / quoted;
      const usdyBought = (usdyTarget * budget) / quoted;
      spentAtEntry = cost(stockBought, usdyBought);
      const beforeMaker = await balance(makerCash);
      const sig = await send([
        transferTokenIx(addrs.usdcVault, makerCash, desk, spentAtEntry),
        assetTransfer(stock, makerStock, stockAccount, maker, stockBought),
        assetTransfer(usdy, makerUsdy, usdyAccount, maker, usdyBought),
      ]);
      assert.equal((await balance(makerCash)) - beforeMaker, spentAtEntry);
      assert.equal((await balance(stockAccount)) - initialStock, stockBought);
      assert.equal((await balance(usdyAccount)) - initialUsdy, usdyBought);
      assert.equal(
        userDeposits - (await balance(addrs.usdcVault)),
        spentAtEntry,
      );
      entryFill = {
        source: "funded fixture maker",
        spreadBps: 50,
        spentUsd: usd(spentAtEntry),
        stockBought: Number(stockBought) / 1e8,
        usdyBought: usd(usdyBought),
        sig,
      };
    }
    const collateral = async () => ({
      stock: await balance(stockAccount),
      usdy: await balance(usdyAccount),
      cash: await balance(deskCash),
    });
    async function reconcile() {
      const m = await bridge.fetchMarket();
      assert.equal(m.longRwaLent, m.shortRwaDebt);
      const byTranche = {};
      for (const t of TRANCHES) {
        const issued = BigInt(
          (await rpc.getTokenSupply(addrs.mints[t]).send()).value.amount,
        );
        assert.equal(await balance(accounts[t]), issued);
        assert.equal(m[supply[t]], issued + seedSupply[t]);
        const price = nav[t](m);
        byTranche[t] = {
          navUsd: usd(price),
          issuedClaimUsd: usd(amountOf(issued, price)),
          seedClaimUsd: usd(amountOf(seedSupply[t], price)),
        };
      }
      const marked = total(
        positions.map((t) => amountOf(m[supply[t]], nav[t](m))),
      );
      const vault = await balance(addrs.usdcVault),
        wallet = await balance(walletCash);
      const deskAssets = await collateral();
      const deskMark =
        (deskAssets.stock * m.oraclePriceE6) / 100_000_000n +
        amountOf(deskAssets.usdy, m.usdyPriceE6) +
        deskAssets.cash;
      assert.equal(
        vault + wallet + deskAssets.cash,
        userDeposits +
          lossReserve -
          spentAtEntry +
          total(fills.map((f) => BigInt(f.actualUsdcRaw))),
      );
      return {
        vaultUsd: usd(vault),
        paidUsd: usd(wallet),
        deskStock: Number(deskAssets.stock) / 1e8,
        deskUsdy: usd(deskAssets.usdy),
        deskCashUsd: usd(deskAssets.cash),
        deskMarkUsd: usd(deskMark),
        allClaimsUsd: usd(marked),
        assetsLessClaimsUsd: usd(vault + deskMark - marked),
        byTranche,
      };
    }
    if (lossReserve) {
      const sponsor = await kit.generateKeyPairSigner();
      fork.fundToken(sponsor.address, USDC, Number(lossReserve));
      await send([
        transferTokenIx(
          await ataOf(sponsor.address, USDC),
          addrs.usdcVault,
          sponsor,
          lossReserve,
        ),
      ]);
    }
    const opening = await reconcile();
    async function tick(factor, usdyFactor, impact) {
      const tickMs = backed
        ? startTimeMs + (ticks.length + 1) * 2_000
        : startTimeMs + (ticks.length + 1) * 86_400_000;
      fork.timeTravelToTimestamp(tickMs);
      const px = (openingPx * BigInt(Math.round(factor * 10000))) / 10000n;
      await bridge.publishPrice(
        px,
        (yieldPx * BigInt(Math.round(usdyFactor * 10000))) / 10000n,
        px,
        BigInt(impact),
        true,
        10,
        BigInt(Math.floor(tickMs / 1000)),
      );
      const long = computeLongRebalance(await bridge.fetchMarket());
      if (long.kind !== "none") await bridge.rebalanceLong();
      const short = computeShortRebalance(
        await bridge.fetchMarket(),
        impact > 200,
      );
      if (short.kind !== "none") await bridge.rebalanceShort(impact > 200);
      await bridge.accrueCarry();
      ticks.push({
        factor,
        impactBps: impact,
        long: long.kind,
        short: short.kind,
      });
    }
    for (const factor of spec.path)
      await tick(factor, spec.usdyFactor ?? 1, spec.impact ?? 100);
    const stressed = await reconcile();
    async function redeem(t, pct, phase) {
      const sharesBefore = await balance(accounts[t]);
      const shares = (sharesBefore * BigInt(pct)) / 100n;
      if (!shares) return;
      const cashBefore = await balance(walletCash);
      const vaultBefore = await balance(addrs.usdcVault);
      const [before] = await accountData([market]);
      let status = "paid",
        sig;
      try {
        sig = await send([trade(t, "sell", shares)], user);
      } catch (err) {
        const logs = err.context?.logs ?? err.cause?.context?.logs ?? [];
        const detail = [err.message, ...logs].join(" ");
        const match = detail.match(/custom program error: 0x([a-f0-9]+)/i);
        const code = match
          ? parseInt(match[1], 16)
          : Number(detail.match(/"Custom"\s*:\s*(\d+)/)?.[1]);
        const labels = {
          6006: "collateral gate",
          6007: "insufficient liquidity",
          6018: "below wallet minimum",
        };
        if (!labels[code]) throw err;
        status = labels[code];
        assert.deepEqual((await accountData([market]))[0], before);
      }
      const paid = (await balance(walletCash)) - cashBefore;
      assert.equal(vaultBefore - (await balance(addrs.usdcVault)), paid);
      assert.equal(
        sharesBefore - (await balance(accounts[t])),
        sig ? shares : 0n,
      );
      assert.ok(sig ? paid > 0n : paid === 0n);
      trades.push({
        phase,
        tranche: t,
        shares: usd(shares),
        status,
        paidUsd: usd(paid),
        ...(sig && { sig }),
      });
    }
    for (const [t, pct] of orders[order]) await redeem(t, pct, "vault only");
    const unassisted = await reconcile();
    if ((backed || allocated) && !spec.noBids) {
      // The desk transfers only confirmed token-sale proceeds into the program vault.
      for (const [mint, src, label] of [
        [stock, stockAccount, "AAPLx"],
        [usdy, usdyAccount, "USDY"],
      ]) {
        const amount = await balance(src);
        if (!backed) {
          const m = await bridge.fetchMarket();
          const marked =
            mint === stock
              ? (amount * m.oraclePriceE6) / 100_000_000n
              : amountOf(amount, m.usdyPriceE6);
          const impact = mint === stock ? (spec.impact ?? 100) : 10;
          const proceeds = (marked * BigInt(10000 - impact)) / 10000n;
          const before = await balance(deskCash);
          const dest = mint === stock ? makerStock : makerUsdy;
          const sig = await send([
            assetTransfer(mint, src, dest, desk, amount),
            transferTokenIx(makerCash, deskCash, maker, proceeds),
          ]);
          assert.equal(await balance(src), 0n);
          assert.equal((await balance(deskCash)) - before, proceeds);
          fills.push({
            asset: label,
            amountRaw: String(amount),
            actualUsdcRaw: String(proceeds),
            route: ["funded fixture maker"],
            impactBps: impact,
            sig,
          });
          continue;
        }
        const q = await quote(mint, amount);
        assert.equal(q.inputMint, mint);
        assert.equal(q.outputMint, USDC);
        assert.equal(BigInt(q.inAmount), amount);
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
        assert.equal(msg.staticAccounts[0], desk.address);
        assert.equal(msg.header.numSignerAccounts, 1);
        const bh = (await rpc.getLatestBlockhash().send()).value;
        const messageBytes = kit
          .getCompiledTransactionMessageEncoder()
          .encode({ ...msg, lifetimeToken: bh.blockhash });
        const before = await balance(deskCash);
        const sig = await submit(
          await kit.signTransaction([desk.keyPair], { ...tx, messageBytes }),
        );
        const received = (await balance(deskCash)) - before;
        assert.equal(await balance(src), 0n);
        assert.ok(received >= BigInt(q.otherAmountThreshold));
        fills.push({
          asset: label,
          amountRaw: String(amount),
          quotedUsdcRaw: q.outAmount,
          minimumUsdcRaw: q.otherAmountThreshold,
          actualUsdcRaw: String(received),
          slot: q.contextSlot,
          route: q.routePlan.map((l) => l.swapInfo.label),
          sig,
        });
      }
      await send(
        [
          transferTokenIx(
            deskCash,
            addrs.usdcVault,
            desk,
            await balance(deskCash),
          ),
        ],
        desk,
      );
    }
    // Retry remaining positions after liquidation and after other tranches have exited.
    if (allocated) {
      for (const [t, pct] of orders[order])
        await redeem(t, pct, "after liquidation");
    }
    for (const t of ["senior", "short", "mezz", "long"])
      await redeem(t, 100, "retry");
    const ending = await reconcile();
    return {
      scenario: spec.name,
      order,
      custody: policy,
      reserveUsd: usd(lossReserve),
      entryFill,
      openingStockUsd: usd(openingPx),
      openingUsdyUsd: usd(yieldPx),
      opening,
      ticks,
      stressed,
      trades,
      unassisted,
      fills,
      ending,
    };
  } finally {
    fork.stop();
  }
}

let terminalStock = 200,
  terminalUsdy = 1.15;
if (backed) {
  terminalStock = usd(BigInt((await quote(stock, 100_000_000n)).outAmount));
  terminalUsdy = usd(BigInt((await quote(usdy, S)).outAmount));
}
const report = {
  mode: backed
    ? "mainnet fork with Jupiter reserve sales"
    : "deterministic local SVM",
  programSha256: createHash("sha256").update(so).digest("hex"),
  runAt: new Date().toISOString(),
  referenceStock: terminalStock,
  referenceUsdy: terminalUsdy,
  results: [],
};
for (const spec of backed ? paths.filter((s) => s.name === "up60") : paths) {
  for (const order of backed ? ["seniorFirst"] : Object.keys(orders)) {
    for (const policy of [
      "current",
      "buy inventory",
      "buy inventory + reserve",
    ]) {
      const row = await run(spec, order, terminalStock, terminalUsdy, policy);
      report.results.push(row);
      console.log(
        row.scenario,
        row.order,
        row.custody,
        "paid",
        row.ending.paidUsd.toFixed(2),
        "assets less claims",
        row.ending.assetsLessClaimsUsd.toFixed(2),
        "open wallet claims",
        Object.values(row.ending.byTranche)
          .reduce((sum, t) => sum + t.issuedClaimUsd, 0)
          .toFixed(2),
      );
    }
  }
}
if (output) await writeFile(output, JSON.stringify(report, null, 2) + "\n");
