// Stage only the web build, bundled API and public addresses. Never upload the workspace.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { loadMarketConfigs } from "../apps/api/src/marketConfig.ts"

const root = resolve(import.meta.dirname, "..")
process.chdir(root)
const dir = "dist/devnet"
const manifest = JSON.parse(readFileSync("apps/program/devnet.json", "utf8"))
const configs = loadMarketConfigs(root).map(cfg => ({
  ...cfg, marketAddress: manifest.markets[cfg.symbol].market
}))
if (configs.length !== Object.keys(manifest.markets).length) throw Error("Incomplete devnet market list")
const write = (name, value) => writeFileSync(dir + "/" + name, JSON.stringify(value, null, 2) + "\n")
for (const sub of ["api", "public"]) rmSync(dir + "/" + sub, { recursive: true, force: true })
mkdirSync(dir + "/api", { recursive: true })
cpSync("apps/web/dist", dir + "/public", { recursive: true })
write("markets.json", { program: manifest.program, configs })
write("vercel.json", {
  framework: null, outputDirectory: "public", installCommand: "", buildCommand: "",
  functions: { "api/terminal.mjs": { includeFiles: "markets.json", maxDuration: 150 } },
  rewrites: [
    { source: "/api/:route*", destination: "/api/terminal?route=:route*" },
    { source: "/app/:path*", destination: "/index.html" }
  ],
  crons: [{ path: "/api/keeper", schedule: "* * * * *" }]
})
writeFileSync(dir + "/.vercelignore", ".env*\n.git*\n")
execFileSync("npx", ["--yes", "esbuild@0.27.4", "apps/api/src/devnet.ts", "--platform=node",
  "--bundle", "--format=esm", "--target=node24", "--outfile=" + dir + "/api/terminal.mjs",
  "--banner:js=import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
], { stdio: "inherit" })
