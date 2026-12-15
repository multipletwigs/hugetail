// Single in-memory fork per process. Only the authenticated terminal API listens externally.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { Surfnet } from "@solana/surfpool";
import { createKeyPairSignerFromBytes, getTransactionDecoder } from "@solana/kit";
import {
  PROGRAM_ID, SYSTEM_PROGRAM, ataOf, configPda, marketPda, marketAddresses, programDataAddress,
  initializeConfigIx, initializeMarketIx, enableTradingIx, transferTokenIx,
} from "../../api/src/program.ts";
import { MAINNET_USDC_MINT as usdcMint, setProgramAuthority, setTokenBalance } from "../../api/src/surfnet.ts";
import { tryCreateChain } from "../../api/src/solana.ts";
import { fetchSpotPrices } from "../../api/src/coingecko.ts";
import { Hub } from "../../api/src/hub.ts";
import { serveTerminal } from "../../api/src/devnet.ts";

const secret = process.env.FORK_ACCESS_TOKEN;
if (!secret || !process.env.MAINNET_RPC_URL || process.env.KEEPER_SECRET_KEY_JSON ||
    process.env.KEEPER_KEYPAIR_PATH || process.env.HUGETAIL_PROGRAM_ID) {
  throw Error("Run the fork with isolated credentials");
}
const configs = JSON.parse(readFileSync("fork-markets.json", "utf8"));
const prices = fetchSpotPrices(configs.map(c => c.coingeckoId));
const fork = Surfnet.startWithConfig({ offline: false, blockProductionMode: "clock", slotTimeMs: 400, remoteRpcUrl: process.env.MAINNET_RPC_URL });
// Retain the native validator for the lifetime of the server, including idle periods.
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => {
  fork.stop();
  process.exit(0);
});
const payer = await createKeyPairSignerFromBytes(fork.payerSecretKey);
fork.deploy({ programId: PROGRAM_ID, soPath: resolve("hugetail.so") });
await setProgramAuthority(fork.rpcUrl, PROGRAM_ID, payer.address);
Object.assign(process.env, {
  SOLANA_RPC_URL: fork.rpcUrl, SOLANA_WS_URL: fork.wsUrl,
  KEEPER_SECRET_KEY_JSON: JSON.stringify([...fork.payerSecretKey]),
});
const chain = await tryCreateChain();
if (chain?.cluster !== "mainnet-fork" || !chain.prepareCover) throw Error("Expected a private Surfpool fork");
const setup = (...ixs) => chain.send(ixs.map(ix => ({
  ...ix, accounts: ix.accounts.map(({ address, role }) => ({ address, role })),
})));
const config = await configPda();
await setup(initializeConfigIx(payer, await programDataAddress(), config, payer.address));
const { rwaUsd, usdyUsd } = await prices;
const e6 = value => BigInt(Math.round(value * 1e6));
const cash = await ataOf(payer.address, usdcMint);
await setTokenBalance(fork.rpcUrl, payer.address, usdcMint, e6(configs.reduce((s,c) => s + c.seed.deskUsdcReserve, 0)));
for (const cfg of configs) {
  const mint = cfg.dex.mint;
  const market = await marketPda(mint);
  const addresses = await marketAddresses(market);
  const px = e6(rwaUsd.get(cfg.coingeckoId));
  const long = e6(cfg.seed.longRwa);
  const debt = e6(cfg.seed.shortBorrowRwa);
  await setup(initializeMarketIx(payer, config, mint, market, {
    keeper: payer.address, usdcMint, seniorMint: SYSTEM_PROGRAM, longMint: SYSTEM_PROGRAM,
    shortMint: SYSTEM_PROGRAM, initialPriceE6: px, initialUsdyPriceE6: e6(usdyUsd),
    initialDexPriceE6: px, initialDexImpactBps: BigInt(cfg.seed.dexImpactBps),
    initialEwmaVarE12: BigInt(cfg.seed.ewmaVarE12), initialTs: BigInt(Math.floor(Date.now() / 1000)),
    initialLongRwa: long, initialSeniorSupply: (long * px / 1_000_000n) * 2n / 3n,
    initialShortBorrowRwa: debt, initialShortUsdc: (debt * px / 1_000_000n) * 3n / 4n,
    deskRwaReserve: e6(cfg.seed.deskRwaReserve), deskUsdcReserve: e6(cfg.seed.deskUsdcReserve),
  }));
  await setup(enableTradingIx(payer, usdcMint, addresses));
  await setup(transferTokenIx(cash, addresses.usdcVault, payer, e6(cfg.seed.deskUsdcReserve)));
}
const hub = await Hub.create(configs);
if (!hub.getState().markets.every(m => m.walletTrading && m.coverMode === "atomic")) {
  throw Error("Cover vault initialization incomplete");
}
hub.startPolling(4000);

const shocks = new Map();
const pending = new Map();
const messageId = wire => createHash("sha256").update(getTransactionDecoder().decode(Buffer.from(wire, "base64")).messageBytes).digest("hex");
const server = createServer(async (req,res) => {
  const json = (status, value) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(value));
  };
  if (req.headers.authorization !== "Bearer " + secret) return json(401, { error: "Unauthorized" });
  const url = new URL(req.url, "http://localhost");
  if (url.searchParams.has("route") || url.pathname === "/api/keeper") return json(404, {});
  try {
    if (req.method === "POST") {
      let raw = "";
      for await (const part of req) {
        raw += part;
        if (raw.length > 6000) return json(413, { error: "Request too large" });
      }
      req.body = JSON.parse(raw);
      const now = Date.now();
      if (url.pathname === "/api/shock") {
        const { market, shockPct } = req.body;
        if (![0,20].includes(shockPct) || !configs.some(c => c.id === market)) return json(400, { error: "Invalid scenario" });
        const prev = shocks.get(market);
        if (shockPct && prev && now < prev.until) return json(429, { error: "Wait a minute before repeating this scenario." });
        clearTimeout(prev?.timer);
        if (shockPct) {
          const timer = setTimeout(() => hub.setShock(market, 0).catch(() => {}), 45_000);
          shocks.set(market, { timer, until: now + 60_000 });
        }
        await hub.setShock(market, shockPct);
        return json(200, hub.getState());
      }
      // Only relay a signed transaction matching an unexpired quote from this fork.
      for (const [id, expires] of pending) if (expires < now) pending.delete(id);
      if (url.pathname === "/api/trade/build") {
        if (pending.size >= 512) return json(429, { error: "Demo is busy. Please retry." });
        const quote = await hub.buildTrade(req.body);
        pending.set(messageId(quote.transaction), now + 60_000);
        return json(200, quote);
      }
      if (url.pathname === "/api/trade/send" && !pending.delete(messageId(req.body.transaction))) {
        return json(400, { error: "Quote expired. Please retry." });
      }
    }
    await serveTerminal(req, res, hub);
  } catch {
    if (res.headersSent) res.end();
    else json(400, { error: "Could not apply this demo request. Check the amount and try again." });
  }
});
server.listen(Number(process.env.PORT ?? 3000), process.env.HOST ?? "127.0.0.1", () => console.log("Surfpool terminal ready"));
