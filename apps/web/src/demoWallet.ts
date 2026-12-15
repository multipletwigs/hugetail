import { generateKeyPair, getAddressFromPublicKey } from "@solana/kit";
import type { AppState } from "./api";

const loopback = ["localhost", "127.0.0.1", "[::1]"];
const sessionKey = "hugetail.surfpool.active";

export function canDemo(chain: AppState["chain"]) {
  if (chain?.cluster === "devnet" || chain?.cluster === "surfpool") return window.isSecureContext;
  if (chain?.cluster !== "mainnet-fork" || !chain.rpcUrl) return false;
  try {
    return (
      loopback.includes(location.hostname) &&
      loopback.includes(new URL(chain.rpcUrl).hostname)
    );
  } catch {
    return false;
  }
}

export function demoActive() {
  try {
    return sessionStorage.getItem(sessionKey) === "1";
  } catch {
    return false;
  }
}

export function rememberDemo(active: boolean) {
  try {
    if (active) sessionStorage.setItem(sessionKey, "1");
    else sessionStorage.removeItem(sessionKey);
  } catch {
    // A browser that blocks session storage can still open the wallet manually.
  }
}

// Store the non-exportable CryptoKey directly. Only the public address and
// signed transactions go to the API. A single read/write transaction also
// keeps two tabs starting at once from replacing each other's keys.
export async function openDemoWallet() {
  const fresh = await generateKeyPair(false);
  const keys = await new Promise<CryptoKeyPair>((resolve, reject) => {
    const request = indexedDB.open("hugetail-surfpool", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("keys", "readwrite");
      const store = tx.objectStore("keys");
      const get = store.get("demo");
      get.onsuccess = () => {
        if (!get.result) store.add(fresh, "demo");
      };
      tx.oncomplete = () => resolve(get.result ?? fresh);
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  });
  return { keys, address: await getAddressFromPublicKey(keys.publicKey) };
}

export type DemoWallet = Awaited<ReturnType<typeof openDemoWallet>>;
