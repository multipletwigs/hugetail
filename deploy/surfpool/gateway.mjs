// Serve the terminal immediately. Only a visit to the trading app starts the private validator.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, request } from "node:http";

const files = new Map();
for (const name of ["index.html", "icon.svg", "og-image.png", "twitter-image.png",
  ...readdirSync("public/assets").map(n => "assets/" + n)]) {
  files.set("/" + name, readFileSync("public/" + name));
}
// Link previews for the terminal should open the terminal, even without JavaScript.
const appHtml = files.get("/index.html").toString().replace('content="https://hugetail.com/"', 'content="https://hugetail.com/app"');
files.set("/app.html", Buffer.from(appHtml));
const types = { html: "text/html", css: "text/css", js: "text/javascript", svg: "image/svg+xml", png: "image/png" };
const routes = new Set(["GET state", "GET stream", "GET history", "GET candles", "GET wallet",
  "POST shock", "POST faucet", "POST trade/build", "POST trade/send"]);
const secret = randomBytes(32).toString("hex");
const port = Number(process.env.PORT || 8080);
const backend = port === 3001 ? 3002 : 3001;
const idle = Number(process.env.FORK_IDLE_SECONDS ?? 180) * 1000;
const rate = new Map();
let child, starting, lastUse = 0;
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, PORT: String(backend), FORK_ACCESS_TOKEN: secret,
  COINGECKO_API_KEY: process.env.COINGECKO_API_KEY, MAINNET_RPC_URL: process.env.MAINNET_RPC_URL,
  RAYON_NUM_THREADS: "2", TOKIO_WORKER_THREADS: "2",
};
if (!env.MAINNET_RPC_URL || !env.COINGECKO_API_KEY) throw Error("Missing data provider credentials");

function ready() {
  lastUse = Date.now();
  if (starting) return starting;
  const worker = spawn(process.execPath, ["server.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
  child = worker;
  starting = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => worker.kill(), 100_000);
    worker.stdout.on("data", data => {
      if (!data.toString().includes("Surfpool terminal ready")) return;
      console.log("Surfpool ready");
      clearTimeout(timeout);
      resolve();
    });
    worker.stderr.on("data", data => {
      const line = data.toString().split("\n").find(l => /^(Error|TypeError|SolanaError|RangeError):/.test(l));
      if (line) console.warn(line.replace(/https?:\S+/g, "[url]").slice(0, 110));
    });
    worker.on("exit", (code, signal) => {
      clearTimeout(timeout);
      console.log("Fork stopped", code, signal);
      if (child === worker) { child = undefined; starting = undefined; }
      reject(Error("Fork stopped"));
    });
  });
  return starting;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, item] of rate) if (item.end < now) rate.delete(key);
  if (child && now - lastUse > idle) child.kill();
}, 10_000).unref();
process.on("SIGTERM", () => { child?.kill(); process.exit(0); });

createServer(async (req, res) => {
  const reply = (status, error) => {
    if (res.headersSent || res.destroyed) return res.end();
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ error }));
  };
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: true, fork: child ? "active" : "asleep" }));
    }
    const file = path === "/" ? "/index.html" : ["/app", "/app/"].includes(path) ? "/app.html" : path;
    if (files.has(file)) {
      res.writeHead(200, { "content-type": types[file.split(".").pop()] || "application/octet-stream",
        "content-length": files.get(file).length,
        "cache-control": file.startsWith("/assets/") ? "public, max-age=31536000, immutable" :
          file.endsWith(".png") ? "public, max-age=3600" : "no-cache",
        "x-content-type-options": "nosniff", "x-frame-options": "DENY" });
      return res.end(files.get(file));
    }
    if (!path.startsWith("/api/") || !routes.has(req.method + " " + path.slice(5)) || url.searchParams.has("route"))
      return reply(404, "Unknown endpoint");
    if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return reply(403, "Invalid origin");
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").at(-1).trim();
    const now = Date.now();
    let quota = rate.get(ip);
    if (!quota || quota.end <= now) rate.set(ip, quota = { end: now + 60_000, used: 0 });
    if (++quota.used > 240) return reply(429, "Please retry in a minute.");
    if (req.method === "POST" && (!req.headers["content-type"]?.startsWith("application/json") ||
        !Number(req.headers["content-length"]) || Number(req.headers["content-length"]) > 6000))
      return reply(400, "Invalid request");
    await ready();
    if (res.destroyed) return;
    const upstream = request({
      host: "127.0.0.1", port: backend, path: path + url.search, method: req.method,
      headers: { authorization: "Bearer " + secret, "x-forwarded-for": ip, "content-type": "application/json" },
    }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.on("error", () => res.end());
      response.pipe(res);
    });
    res.on("close", () => upstream.destroy());
    upstream.on("error", () => reply(503, "Fork restarting. Please retry."));
    req.pipe(upstream);
  } catch { reply(503, "The demo could not start. Please retry."); }
}).listen(port, "0.0.0.0", () => console.log("Gateway ready"));
