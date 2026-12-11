// Starts a Surfpool fork of mainnet on http://127.0.0.1:8899 for the markets to run on.
//
//   node scripts/fork.mjs [extra surfpool start flags, e.g. --db .surfpool/fork.sqlite]
//
// Accounts are copied from mainnet the first time a transaction touches them; every write stays
// local. The upstream is MAINNET_RPC_URL from the root .env (a keyed RPC avoids the public
// endpoint's rate limits). It is handed to Surfpool through its SURFPOOL_DATASOURCE_RPC_URL
// environment variable, not a flag, so the key never shows up in `ps` or a script.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const rootEnv = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

const upstream = process.env.MAINNET_RPC_URL;
if (!upstream) {
  console.warn("MAINNET_RPC_URL is not set: forking the public endpoint, which rate-limits hard.");
}
// Surfpool writes logs into its working directory; keep them in the gitignored .surfpool/.
const cwd = fileURLToPath(new URL("../.surfpool/", import.meta.url));
mkdirSync(cwd, { recursive: true });

const child = spawn(
  "surfpool",
  [
    "start",
    ...(upstream ? [] : ["--network", "mainnet"]),
    "--no-tui",
    "--no-deploy",
    ...process.argv.slice(2),
  ],
  {
    cwd,
    stdio: "inherit",
    env: upstream ? { ...process.env, SURFPOOL_DATASOURCE_RPC_URL: upstream } : process.env,
  },
);
child.on("error", (err) => {
  console.error(
    err.code === "ENOENT"
      ? "surfpool is not installed: curl -sL https://run.surfpool.run/ | bash"
      : err,
  );
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
