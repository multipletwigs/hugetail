import { useCallback, useEffect, useRef, useState } from "react";
import {
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  signTransaction,
  type Transaction,
} from "@solana/kit";
import { useClient } from "@solana/react";
import { useConnectedWallet } from "@solana/kit-plugin-wallet/react";
import {
  buildTrade,
  fetchWallet,
  requestFaucet,
  sendTrade,
  type AppState,
  type Side,
  type Tranche,
  type WalletBalances,
} from "./api";
import {
  canDemo,
  demoActive,
  openDemoWallet,
  rememberDemo,
  type DemoWallet,
} from "./demoWallet";
import type { AppClient } from "./providers";

const REFRESH_MS = 10_000;
const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message : "Wallet unavailable. Try again.";

export function useWalletAccount(chain: AppState["chain"]) {
  const client = useClient<AppClient>();
  const browserWallet = useConnectedWallet(client);
  const connected = chain?.cluster === "surfpool" ? null : browserWallet;
  const allowDemo = canDemo(chain) && !connected;
  const [local, setLocal] = useState<DemoWallet | null>(null);
  const demo = allowDemo ? local : null;
  const address = chain
    ? (demo?.address ?? connected?.account.address ?? null)
    : null;
  const signer = connected?.signer ?? null;
  const [loaded, setLoaded] = useState<WalletBalances | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const latest = useRef<Promise<WalletBalances> | null>(null);

  useEffect(() => {
    if (!allowDemo || !demoActive()) return;
    let cancelled = false;
    openDemoWallet().then(
      (wallet) => {
        if (!cancelled) setLocal(wallet);
      },
      (err) => {
        if (!cancelled) setError(errorMessage(err));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [allowDemo]);

  // A slow poll must never overwrite the balance fetched right after a fill.
  const refresh = useCallback(() => {
    if (!address) return;
    const request = fetchWallet(address);
    latest.current = request;
    return request.then(
      (snapshot) => {
        if (request !== latest.current) return;
        setLoaded(snapshot);
        setLoadFailed(false);
      },
      () => {
        if (request === latest.current) setLoadFailed(true);
      }
    );
  }, [address]);

  useEffect(() => {
    if (!address) return;
    const initial = setTimeout(refresh, 0);
    const timer = setInterval(refresh, REFRESH_MS);
    return () => {
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [address, refresh]);

  const swap = useCallback(
    async (market: string, tranche: Tranche, side: Side, amount: number) => {
      if (!address) throw new Error("Connect a wallet first");
      const unsigned = await buildTrade(market, tranche, side, amount, address);
      const transaction = getTransactionDecoder().decode(
        getBase64Encoder().encode(unsigned)
      ) as Transaction;
      let signed: Transaction | undefined;
      if (demo) {
        signed = await signTransaction([demo.keys], transaction);
      } else if (signer && "modifyAndSignTransactions" in signer) {
        [signed] = await signer.modifyAndSignTransactions([transaction]);
      } else {
        throw new Error("This wallet cannot sign transactions");
      }
      if (!signed) throw new Error("The wallet did not return a signature");
      const signature = await sendTrade(
        getBase64EncodedWireTransaction(signed)
      );
      await refresh();
      return signature;
    },
    [address, demo, signer, refresh]
  );

  // Funding is always user-initiated. Reloading, polling and switching markets
  // must never add cash to a wallet with an open position.
  async function startDemo() {
    if (!allowDemo || busy) return;
    setBusy(true);
    setError(null);
    try {
      const wallet = await openDemoWallet();
      const balances = await fetchWallet(wallet.address);
      if (!balances.usdc && !balances.positions.length)
        await requestFaucet(wallet.address);
      rememberDemo(true);
      setLocal(wallet);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function disconnectDemo() {
    rememberDemo(false);
    setLocal(null);
    setLoaded(null);
    setError(null);
  }

  async function faucet() {
    if (!address || busy) return;
    setBusy(true);
    setError(null);
    try {
      await requestFaucet(address);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return {
    address,
    balances: loaded?.address === address ? loaded : null,
    swap,
    faucet,
    busy,
    error,
    refresh,
    loadFailed,
    demo: Boolean(demo),
    startDemo: allowDemo && !demo ? startDemo : undefined,
    disconnectDemo,
  };
}

export type WalletAccount = ReturnType<typeof useWalletAccount>;
