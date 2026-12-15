import { execFileSync } from "node:child_process"
import { mkdirSync, copyFileSync, readFileSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { marketConfigPaths } from "../apps/api/src/marketConfig.ts"

const root = resolve(import.meta.dirname, "..")
process.chdir(root)
const dir = process.argv[2] ?? "dist/devnet/fork"
mkdirSync(dir, { recursive: true })
const configs = marketConfigPaths(root).map(file => ({
  ...JSON.parse(readFileSync(file, "utf8")), id: basename(file, ".json")
}))
writeFileSync(dir + "/fork-markets.json", JSON.stringify(configs))
copyFileSync("apps/program/target/deploy/hugetail.so", dir + "/hugetail.so")
execFileSync("npx", ["--yes", "esbuild@0.27.4", "apps/program/scripts/hosted-surfpool.mjs",
  "--external:@solana/surfpool", "--platform=node", "--bundle", "--format=esm", "--target=node22",
  "--outfile=" + dir + "/server.mjs",
  "--banner:js=import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
], { stdio: "inherit" })
