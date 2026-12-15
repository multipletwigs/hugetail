// Upload only the allowlisted container inputs, never .env, the program authority or a wallet.
import { copyFileSync, mkdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

process.chdir(resolve(import.meta.dirname, ".."))
const dir = "dist/railway"
mkdirSync(dir, { recursive: true })
for (const name of ["Dockerfile", "package.json", "package-lock.json", "gateway.mjs", ".dockerignore"]) {
  copyFileSync("deploy/surfpool/" + name, dir + "/" + name)
}
execFileSync(process.execPath, ["scripts/build-fork.mjs", dir], { stdio: "inherit" })
execFileSync("pnpm", ["--filter", "@hugetail/web", "build", "--outDir", "../../dist/railway/public", "--emptyOutDir"], {
  stdio: "inherit", env: { ...process.env, VITE_SURFPOOL: "1" }
})
