// Offline integration test of the actual API keeper, RPC sender and Surfpool counterparty.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Surfnet } from "@solana/surfpool";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import {
  PROGRAM_ID,
  SYSTEM_PROGRAM,
  TOKEN_2022_PROGRAM,
  TOKEN_PROGRAM,
  configPda,
  marketPda,
  marketAddresses,
  coverVaultAddresses,
  programDataAddress,
  initializeConfigIx,
  initializeMarketIx,
  enableTradingIx,
} from "../../api/src/program.ts";
import { USDY_MINT } from "../../api/src/flashCover.ts";
import { applyShortRebalance, computeShortRebalance, rwaToUsd } from "../../api/src/engine.ts";
import { MarketKeeper } from "../../api/src/keeper.ts";
import { tryCreateChain, tryCreateOnChainBridge } from "../../api/src/solana.ts";
import { MAINNET_USDC_MINT as USDC, setProgramAuthority } from "../../api/src/surfnet.ts";

const cfg = JSON.parse(await readFile(new URL("./markets/aaplx.json", import.meta.url)));
cfg.id = "aaplx";
const stock = cfg.dex.mint;
const capStock = JSON.parse(await readFile(new URL("./markets/nvdax.json", import.meta.url))).dex.mint;
const S = 1_000_000n;
const fork = Surfnet.startWithConfig({ offline: true });
try {
  const now = Math.floor(Date.now() / 1000);
  for (const [mint, program, decimals] of [
    [stock, TOKEN_2022_PROGRAM, 8],
    [capStock, TOKEN_2022_PROGRAM, 8],
    [USDY_MINT, TOKEN_PROGRAM, 6],
    [USDC, TOKEN_PROGRAM, 6],
  ]) {
    const data = Buffer.alloc(82);
    data[44] = decimals;
    data[45] = 1;
    fork.setAccount(mint, 2_000_000, data, program);
  }
  const payer = await createKeyPairSignerFromBytes(fork.payerSecretKey);
  fork.deploy({
    programId: PROGRAM_ID,
    soPath: fileURLToPath(new URL("../target/deploy/hugetail.so", import.meta.url)),
  });
  await setProgramAuthority(fork.rpcUrl, PROGRAM_ID, payer.address);
  Object.assign(process.env, {
    SOLANA_RPC_URL: fork.rpcUrl,
    SOLANA_WS_URL: fork.wsUrl,
    KEEPER_SECRET_KEY_JSON: JSON.stringify([...fork.payerSecretKey]),
  });
  const chain = await tryCreateChain();
  assert.ok(chain?.prepareCover);
  const config = await configPda();
  const market = await marketPda(stock);
  const addrs = await marketAddresses(market);
  const vaults = await coverVaultAddresses(market);
  // The chain fee payer already carries the keeper signer.
  const setup = (ix) =>
    chain.send([{ ...ix, accounts: ix.accounts.map(({ address, role }) => ({ address, role })) }]);
  await setup(initializeConfigIx(payer, await programDataAddress(), config, payer.address));
  const setupMarket = (mint, pda, initialEwmaVarE12) => setup(
    initializeMarketIx(payer, config, mint, pda, {
      keeper: payer.address,
      usdcMint: USDC,
      seniorMint: SYSTEM_PROGRAM,
      longMint: SYSTEM_PROGRAM,
      shortMint: SYSTEM_PROGRAM,
      initialPriceE6: 100n * S,
      initialUsdyPriceE6: S,
      initialDexPriceE6: 100n * S,
      initialDexImpactBps: 20n,
      initialEwmaVarE12,
      initialTs: BigInt(now),
      initialLongRwa: 30n * S,
      initialSeniorSupply: 2000n * S,
      initialShortUsdc: 750n * S,
      initialShortBorrowRwa: 10n * S,
      deskRwaReserve: 100n * S,
      deskUsdcReserve: 100_000n * S,
    }),
  );
  // A drop from $100 to $91 leaves $910 owed and enough inventory to borrow $455 more.
  await setupMarket(capStock, await marketPda(capStock), 25_000_000n);
  const capped = await tryCreateOnChainBridge(chain, capStock);
  await capped.publishPrice(91n * S, S, 91n * S, 20n, true, 10, BigInt(now + 2));
  for (const limit of [910n, 900n]) {
    await capped.updateCaps(100_000n * S, limit * S, 500n * S);
    const atLimit = await capped.fetchMarket();
    assert.equal(computeShortRebalance(atLimit).kind, "none");
    await assert.rejects(capped.rebalanceShort(false), (err) => err.cause?.context?.code === 6009, "RebalanceNotNeeded");
    assert.deepEqual(await capped.fetchMarket(), atLimit);
  }
  await capped.updateCaps(100_000n * S, 1000n * S, 500n * S);
  const simulated = await capped.fetchMarket();
  const plan = applyShortRebalance(simulated);
  assert.equal(plan.kind, "borrow_and_sell_to_relever");
  assert.equal(plan.rwaAmount, (90n * S) / 91n);
  await capped.rebalanceShort(false);
  const cappedState = await capped.fetchMarket();
  assert.equal(cappedState.shortRwaDebt, 10n * S + plan.rwaAmount);
  assert.equal(cappedState.longRwaLent, cappedState.shortRwaDebt);
  assert.equal(rwaToUsd(cappedState.shortRwaDebt, cappedState.oraclePriceE6), 999_999_910n);
  assert.equal(computeShortRebalance(cappedState).kind, "none", "remaining $0.000090 cannot fund another unit");
  // A rally can put existing debt above the cap. Repayment must still work.
  await capped.publishPrice(120n * S, S, 120n * S, 20n, true, 10, BigInt(now + 4));
  const rally = await capped.fetchMarket();
  assert.ok(rwaToUsd(rally.shortRwaDebt, rally.oraclePriceE6) > rally.maxShortDebtUsd);
  assert.equal(applyShortRebalance(rally).kind, "buy_rwa_to_cover");
  await capped.rebalanceShort(false);
  const repaid = await capped.fetchMarket();
  assert.ok(repaid.shortRwaDebt < cappedState.shortRwaDebt);
  assert.equal(repaid.shortRwaDebt, rally.shortRwaDebt);
  console.log("PASS: keeper limits new borrowing and can still repay above the dollar cap");

  await setupMarket(stock, market, 289_000_000n);
  await setup(enableTradingIx(payer, USDC, addrs));
  const bridge = await tryCreateOnChainBridge(chain, stock);
  const balances = () => chain.tokenAmounts([vaults.rwaVault, vaults.usdyVault, addrs.usdcVault]);
  const tick = (price, seconds, impact = 20) => ({
    fetchedAt: (now + seconds) * 1000,
    observedAt: (now + seconds) * 1000,
    rwaUsd: price,
    dexPriceUsd: price,
    dexQuoteLive: true,
    dexImpactBps: impact,
    usdyPriceE6: S,
    usdySwapSlipBps: 10,
    source: "fixture",
  });
  const actualFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) =>
    String(url).startsWith(fork.rpcUrl)
      ? actualFetch(url, opts)
      : Response.json({ prices: Array.from({ length: 30 }, (_, i) => [i, 100]) });
  const keeper = await MarketKeeper.create(cfg, tick(100, 0), chain);
  globalThis.fetch = actualFetch;
  assert.equal(keeper.getSnapshot().coverMode, "atomic");
  const initial = keeper.getSnapshot();
  assert.equal(initial.yieldBreakdown.financedUsd, 2000);
  assert.equal(initial.yieldBreakdown.shortSharePct, 15);
  assert.equal(initial.tranches.mezz.carrySharePct, 35);
  assert.equal(initial.tranches.senior.carrySharePct, 50);
  const before = await balances();
  assert.deepEqual(before, [2000n * S, 1750n * S, 0n]);
  await keeper.applyFeed(tick(120, 2));
  const filled = keeper.coverHistory()[0];
  console.log("Stock return", filled);
  assert.equal(filled?.outcome, "filled");
  assert.equal(filled.route, "dex");
  const after = await balances();
  const state = await bridge.fetchMarket();
  assert.equal(after[0] - before[0], (10n * S - state.shortRwaDebt) * 100n);
  assert.equal(after[1], state.shortUsdyShares);
  assert.equal(filled.usdySpent, Number(before[1] - after[1]) / 1e6);
  assert.equal(filled.filledRwa, Number(10n * S - state.shortRwaDebt) / 1e6);
  assert.ok(after[1] < before[1]);
  assert.equal(state.oraclePriceE6, 120n * S);
  await chain.prepareCover(bridge.trading, state);
  assert.deepEqual(await balances(), after, "restart must not refill existing vaults");
  await keeper.applyFeed(tick(145, 4, 250));
  const cash = keeper.coverHistory()[0];
  console.log("Cash return", cash);
  assert.equal(cash.route, "internal");
  assert.equal(cash.outcome, "filled");
  const settled = await balances();
  assert.ok(settled[2] > 0n && settled[1] < after[1]);
  assert.equal(settled[0], after[0]);
  const preFailure = await bridge.fetchMarket();
  assert.ok(preFailure.shortRwaDebt > 0n);
  // Remove the fixture maker's payout leg only. Finalize must reject the underfill.
  const send = chain.send;
  chain.send = (ixs) => send(ixs.length === 5 ? ixs.filter((_, i) => i !== 3) : ixs);
  await keeper.applyFeed(tick(180, 6));
  const failed = keeper.coverHistory()[0];
  console.log("Rejected cover", failed);
  assert.equal(failed.outcome, "failed_swap");
  assert.deepEqual(await balances(), settled);
  const final = await bridge.fetchMarket();
  assert.equal(final.shortRwaDebt, preFailure.shortRwaDebt);
  assert.equal(final.oraclePriceE6, 180n * S);
  assert.equal(failed.attempts, 3);
  assert.equal(keeper.getSnapshot().events[0].kind, "cover_failed");
  // Use the cluster clock and a matching keeper tick to exercise a real accrual.
  const later = now + 120;
  fork.timeTravelToTimestamp(later * 1000);
  const realNow = Date.now;
  try {
    Date.now = () => later * 1000;
    await keeper.applyFeed({ ...tick(180, 120), usdyPriceE6: 1_010_000n });
  } finally {
    Date.now = realNow;
  }
  const accrued = await bridge.fetchMarket();
  const breakdown = keeper.getSnapshot().yieldBreakdown;
  assert.equal(breakdown.eligibleGainUsd, 0);
  assert.ok(breakdown.lastCredit?.seniorPerToken > 0);
  assert.equal(
    breakdown.lastCredit.seniorPerToken,
    Number(accrued.seniorIndexE6 - final.seniorIndexE6) / 1e6,
  );
  assert.equal(breakdown.lastCredit.leveragedPerToken, Number(accrued.mezzIndexE6 - final.mezzIndexE6) / 1e6);
  console.log("PASS: stock, cash, restart, failed cover, independent price publication and yield credits");
} finally {
  fork.stop();
}
