import { useState } from "react";
import { useClient } from "@solana/react";
import {
  useConnect,
  useConnectedWallet,
  useDisconnect,
  useWallets,
  useWalletStatus,
} from "@solana/kit-plugin-wallet/react";
import type { AppClient } from "./providers";

export default function App() {
  const client = useClient<AppClient>();
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const status = useWalletStatus(client);
  const connect = useConnect(client);
  const disconnect = useDisconnect(client);

  const [slot, setSlot] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  async function readSlot() {
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetch("/api/slot");
      if (!response.ok) throw new Error("Slot unavailable");
      const result = await response.json();
      setSlot(result.slot);
    } catch {
      setError("Couldn’t read the slot. Try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative min-h-screen overflow-x-clip bg-bg1 text-foreground">
      <main className="relative z-10 mx-auto flex min-h-screen max-w-4xl flex-col gap-10 border-x border-border-low px-6 py-16">
        <header className="space-y-3">
          <h1 className="text-3xl font-semibold tracking-tight">Hugetail</h1>
          <p className="text-muted">Solana devnet</p>
        </header>
        <section className="w-full max-w-3xl space-y-4 rounded-2xl border border-border-low bg-card p-6 shadow-[0_20px_80px_-50px_rgba(0,0,0,0.35)]">
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <p className="text-lg font-semibold">Wallet connection</p>
              <p className="text-sm text-muted">
                Choose a devnet-compatible wallet to connect.
              </p>
            </div>
            <span className="rounded-full bg-cream px-3 py-1 text-xs font-semibold uppercase tracking-wide text-foreground/80">
              {status}
            </span>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {status === "disconnected" && wallets.length === 0 && (
              <p className="text-sm text-muted">
                No compatible wallet detected.
              </p>
            )}
            {wallets.map((wallet) => (
              <button
                key={wallet.name}
                onClick={() => connect.dispatch(wallet)}
                disabled={status !== "disconnected"}
                className="group flex items-center justify-between rounded-xl border border-border-low bg-card px-4 py-3 text-left text-sm font-medium transition hover:-translate-y-0.5 hover:shadow-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className="flex flex-col">
                  <span className="text-base">{wallet.name}</span>
                  <span className="text-xs text-muted">
                    {connected?.wallet === wallet ? "Active" : "Connect"}
                  </span>
                </span>
                <span
                  aria-hidden
                  className="h-2.5 w-2.5 rounded-full bg-border-low transition group-hover:bg-primary/80"
                />
              </button>
            ))}
          </div>

          {(connect.error != null || disconnect.error != null) && (
            <p role="alert" className="text-sm">
              Wallet request failed. Try again.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3 border-t border-border-low pt-4 text-sm">
            <span className="rounded-lg border border-border-low bg-cream px-3 py-2 font-mono text-xs">
              {connected?.account.address ?? "No wallet connected"}
            </span>
            <button
              onClick={() => disconnect.dispatch()}
              disabled={status !== "connected"}
              className="inline-flex items-center gap-2 rounded-lg border border-border-low bg-card px-3 py-2 font-medium transition hover:-translate-y-0.5 hover:shadow-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
            >
              Disconnect
            </button>
          </div>
        </section>
        <section className="max-w-3xl space-y-3 rounded-2xl border border-border-low bg-card p-6">
          <h2 className="text-lg font-semibold">Confirmed slot</h2>
          <div aria-live="polite" className="text-sm">
            {slot && <p className="font-mono">{slot}</p>}
            {error && <p>{error}</p>}
          </div>
          <button
            type="button"
            onClick={readSlot}
            disabled={loading}
            className="rounded-lg border border-border-low px-3 py-2 text-sm font-medium disabled:opacity-60"
          >
            {loading ? "Reading…" : "Read current slot"}
          </button>
        </section>
      </main>
    </div>
  );
}
