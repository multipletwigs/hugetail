import { useCallback, useEffect, useState } from "react";
import {
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  type Transaction,
} from "@solana/kit";
import { useClient } from "@solana/react";
import { useConnectedWallet } from "@solana/kit-plugin-wallet/react";
import {
  buildTrade,
  fetchWallet,
  requestFaucet,
  sendTrade,
  type Side,
  type Tranche,
  type WalletBalances,
} from "./api";
import type { AppClient } from "./providers";

const REFRESH_MS = 10_000;

/**
 * The connected wallet's on-chain balances and the actions that change them. `enabled` is false
 * when the server runs paper markets, in which case nothing is fetched.
 */
export function useWalletAccount(enabled: boolean) {
  const client = useClient<AppClient>();
  const connected = useConnectedWallet(client);
  const address = enabled ? (connected?.account.address ?? null) : null;
  const signer = connected?.signer ?? null;
  // Balances are kept with the address they belong to, so a wallet switch never shows stale ones.
  const [loaded, setLoaded] = useState<WalletBalances | null>(null);

  const refresh = useCallback(async () => {
    if (!address) return;
    try {
      setLoaded(await fetchWallet(address));
    } catch {
      // Keep the last balances; the next refresh retries.
    }
  }, [address]);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    const load = () =>
      fetchWallet(address).then(
        (balances) => {
          if (!cancelled) setLoaded(balances);
        },
        () => {
          // Keep the last balances; the next poll retries.
        }
      );
    void load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [address]);

  /** Builds the swap on the server, has the wallet sign it, and waits for it to confirm. */
  const swap = useCallback(
    async (market: string, tranche: Tranche, side: Side, amount: number) => {
      if (!address) throw new Error("Connect a wallet first");
      if (!signer || !("modifyAndSignTransactions" in signer)) {
        throw new Error("This wallet cannot sign transactions");
      }
      const unsigned = await buildTrade(market, tranche, side, amount, address);
      const transaction = getTransactionDecoder().decode(
        getBase64Encoder().encode(unsigned)
      ) as Transaction;
      const [signed] = await signer.modifyAndSignTransactions([transaction]);
      if (!signed) throw new Error("The wallet did not return a signature");
      const signature = await sendTrade(
        getBase64EncodedWireTransaction(signed)
      );
      await refresh();
      return signature;
    },
    [address, signer, refresh]
  );

  const faucet = useCallback(async () => {
    if (!address) throw new Error("Connect a wallet first");
    await requestFaucet(address);
    await refresh();
  }, [address, refresh]);

  return {
    address,
    balances: loaded && loaded.address === address ? loaded : null,
    swap,
    faucet,
  };
}
