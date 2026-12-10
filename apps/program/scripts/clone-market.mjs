// Builds a market config from any mainnet mint, then creates its stand-in mints on devnet.
//
//   node scripts/clone-market.mjs --mint <mainnet mint address> [--surfpool] [--config-only] [--force]
//
// The mint's decimals come from mainnet; its ticker, name, CoinGecko id and 30-day volatility come
// from CoinGecko. The result is written to scripts/markets/<ticker>.json and handed to
// create-fake-mints.mjs, which creates the fake RWA, fake USDC and the three tranche mints on
// SOLANA_RPC_URL (devnet by default) or, with --surfpool, on a throwaway local validator.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { address, createSolanaRpc } from "@solana/kit";
import { fetchReal30dEwmaVarE12 } from "../../api/src/coingecko.ts";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

function flag(name) {
  return process.argv.includes(name);
}
function option(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const mintArg = option("--mint");
if (!mintArg) {
  throw new Error("Missing --mint <mainnet mint address>");
}
const mint = address(mintArg);

// 1. Decimals from the mainnet mint account.
const mainnet = createSolanaRpc(
  process.env.MAINNET_RPC_URL ?? "https://api.mainnet-beta.solana.com",
);
const { value: mintInfo } = await mainnet
  .getAccountInfo(mint, { encoding: "jsonParsed" })
  .send();
if (mintInfo?.data?.parsed?.type !== "mint") {
  throw new Error(`${mint} is not a token mint on mainnet`);
}
const decimals = mintInfo.data.parsed.info.decimals;

// 2. Ticker, name and price-feed id from CoinGecko's contract lookup.
const cgKey = process.env.COINGECKO_API_KEY?.trim();
const cgBase = cgKey
  ? "https://pro-api.coingecko.com/api/v3"
  : "https://api.coingecko.com/api/v3";
const cgRes = await fetch(`${cgBase}/coins/solana/contract/${mint}`, {
  headers: cgKey ? { "x-cg-pro-api-key": cgKey } : {},
  signal: AbortSignal.timeout(10_000),
});
if (!cgRes.ok) {
  throw new Error(
    `CoinGecko has no listing for ${mint} (HTTP ${cgRes.status}); the keeper needs a CoinGecko price feed`,
  );
}
const coin = await cgRes.json();
const symbol = String(coin.symbol);
const ticker = symbol.toUpperCase();

// 3. Same seed as the bundled demo market, with the volatility measured for this asset.
const { ewmaVarE12, annVolPct } = await fetchReal30dEwmaVarE12(coin.id);

const config = {
  symbol: ticker,
  name: coin.name,
  coingeckoId: coin.id,
  dex: { mint, decimals },
  tokens: {
    rwa: { symbol: `f${ticker}`, name: `Fake ${coin.name}` },
    long: { symbol: `x${ticker}-L`, name: `Hugetail Long ${ticker}` },
    short: { symbol: `x${ticker}-S`, name: `Hugetail Short ${ticker}` },
  },
  seed: {
    longRwa: 100,
    shortBorrowRwa: 30,
    deskRwaReserve: 500,
    deskUsdcReserve: 500000,
    ewmaVarE12: Number(ewmaVarE12),
    dexImpactBps: 127,
    fakeRwaSupply: 1000,
    fakeUsdcSupply: 500000,
  },
};

const fileName = `${symbol.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.json`;
const outPath = fileURLToPath(new URL(`./markets/${fileName}`, import.meta.url));
if (existsSync(outPath) && !flag("--force")) {
  throw new Error(`${outPath} already exists; pass --force to overwrite it`);
}
await writeFile(outPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

console.log(
  `${config.symbol} (${coin.name}): ${decimals} decimals on mainnet, CoinGecko id ${coin.id}, 30d vol ${annVolPct}%`,
);
console.log("Wrote market config to:", outPath);

// 4. Create the stand-in mints for this market.
if (!flag("--config-only")) {
  const args = [
    fileURLToPath(new URL("./create-fake-mints.mjs", import.meta.url)),
    "--market",
    resolve(outPath),
  ];
  if (flag("--surfpool")) args.push("--surfpool");
  const res = spawnSync(process.execPath, args, { stdio: "inherit" });
  process.exitCode = res.status ?? 1;
}
