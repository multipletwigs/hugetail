// One command for local development: `pnpm dev`.
//
//   1. Checks the toolchain (surfpool, solana, anchor).
//   2. Starts a Surfpool mainnet fork on http://127.0.0.1:8899, or reuses one already running
//      (e.g. from `pnpm fork` in another terminal). Its log goes to apps/program/.surfpool/fork.log.
//   3. Builds the program, then deploys it and launches the markets on the fork. The first launch
//      creates the local authority / keeper key, apps/program/.keys/fork-authority.json.
//   4. Runs the API (with that key as keeper) and the web app.
//
// Ctrl+C stops everything this script started. A fork it started is stopped too, and its state
// goes with it; the next run launches the markets again. For paper markets with no chain at all,
// use `pnpm dev:paper`.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const programDir = resolve(root, "apps/program");
const FORK_RPC_URL = "http://127.0.0.1:8899";
const FORK_WS_URL = "ws://127.0.0.1:8900";
const DEFAULT_MARKETS = ["nvdax", "aaplx", "tslax"].map((m) => `apps/program/scripts/markets/${m}.json`);

const envFile = resolve(root, ".env");
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
} else {
  console.warn(
    "No .env found: using CoinGecko's public API, keyless Jupiter and the public mainnet RPC, which\n" +
      "rate-limits hard. Copy .env.example to .env and fill in the keys you have.\n",
  );
}

const markets = (process.env.MARKET_CONFIGS?.split(",") ?? DEFAULT_MARKETS)
  .map((p) => p.trim())
  .filter(Boolean)
  .map((p) => resolve(root, p));
const keeperKey = resolve(programDir, ".keys/fork-authority.json");

const step = (msg) => console.log(`\n\x1b[1m▸ ${msg}\x1b[0m`);
const children = new Set();
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) child.kill("SIGTERM");
  process.exitCode = code;
  // Give children a moment to exit cleanly before leaving.
  setTimeout(() => process.exit(code), 1_500).unref();
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

/** Runs a command to completion, streaming its output; rejects on a non-zero exit. */
function run(cmd, args, opts = {}) {
  return new Promise((ok, fail) => {
    const child = spawn(cmd, args, { stdio: "inherit", ...opts });
    children.add(child);
    child.on("error", fail);
    child.on("exit", (code, signal) => {
      children.delete(child);
      if (code === 0) ok();
      else fail(new Error(`${cmd} ${args.join(" ")} exited with ${signal ?? code}`));
    });
  });
}

function requireTool(cmd, hint) {
  const res = spawnSync(cmd, ["--version"], { stdio: "ignore" });
  if (res.error || res.status !== 0) {
    console.error(`\`${cmd}\` is not installed. ${hint}`);
    process.exit(1);
  }
}

/** True when the RPC answers Surfpool's own method; false when nothing answers at all. */
async function surfnetStatus() {
  try {
    const res = await fetch(FORK_RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "surfnet_getSurfnetInfo", params: [] }),
      signal: AbortSignal.timeout(2_000),
    });
    const body = await res.json();
    return body.error ? "other" : "surfnet";
  } catch {
    return "down";
  }
}

async function startFork() {
  const status = await surfnetStatus();
  if (status === "surfnet") {
    console.log(`Reusing the Surfpool fork already running on ${FORK_RPC_URL}.`);
    return;
  }
  if (status === "other") {
    throw new Error(`Something other than Surfpool is listening on ${FORK_RPC_URL}. Stop it and retry.`);
  }

  const logDir = resolve(programDir, ".surfpool");
  mkdirSync(logDir, { recursive: true });
  const logPath = resolve(logDir, "fork.log");
  const log = createWriteStream(logPath);
  const fork = spawn(process.execPath, [resolve(programDir, "scripts/fork.mjs")], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(fork);
  fork.stdout.pipe(log);
  fork.stderr.pipe(log);
  let exited = false;
  fork.on("exit", (code) => {
    exited = true;
    children.delete(fork);
    if (!shuttingDown) {
      console.error(`\nThe Surfpool fork stopped (exit ${code}). See ${logPath}`);
      shutdown(1);
    }
  });
  console.log(`Starting a Surfpool mainnet fork on ${FORK_RPC_URL} (log: ${logPath})`);

  const deadline = Date.now() + 120_000;
  while ((await surfnetStatus()) !== "surfnet") {
    if (exited) throw new Error(`The fork exited during startup. See ${logPath}`);
    if (Date.now() > deadline) throw new Error(`The fork did not come up within 2 minutes. See ${logPath}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log("Fork is up.");
}

try {
  step("Checking the toolchain");
  requireTool("surfpool", "Install it with: curl -sL https://run.surfpool.run/ | bash");
  requireTool("solana", "Install the Agave tools: https://docs.anza.xyz/cli/install");
  requireTool("anchor", "Install Anchor v2: https://v2.anchor-lang.com/docs/v2/get-started/installation");
  for (const m of markets) {
    if (!existsSync(m)) throw new Error(`Market config not found: ${m}`);
  }

  step("Starting the mainnet fork");
  await startFork();

  step("Building the program");
  await run("anchor", ["build"], { cwd: programDir });

  step("Deploying the program and launching the markets");
  await run(
    process.execPath,
    [resolve(programDir, "scripts/launch-market.mjs"), "--fork", ...markets.flatMap((m) => ["--market", m])],
    { cwd: programDir, env: { ...process.env, FORK_RPC_URL } },
  );

  step("Starting the API and web app");
  const app = spawn("pnpm", ["-r", "--parallel", "--stream", "dev"], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      MARKET_CONFIGS: markets.join(","),
      SOLANA_RPC_URL: FORK_RPC_URL,
      SOLANA_WS_URL: FORK_WS_URL,
      KEEPER_KEYPAIR_PATH: keeperKey,
    },
  });
  children.add(app);
  app.on("exit", (code) => {
    children.delete(app);
    if (!shuttingDown) shutdown(code ?? 1);
  });
} catch (err) {
  if (!shuttingDown) {
    console.error(`\n${err instanceof Error ? err.message : err}`);
    shutdown(1);
  }
}
