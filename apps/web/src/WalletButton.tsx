import { useEffect, useRef, useState } from "react";
import { useClient } from "@solana/react";
import {
  useConnect,
  useConnectedWallet,
  useDisconnect,
  useWallets,
  useWalletStatus,
} from "@solana/kit-plugin-wallet/react";
import type { AppClient } from "./providers";

const short = (address: string) =>
  `${address.slice(0, 4)}…${address.slice(-4)}`;

/** Header control: pick a wallet to connect, or see the connected address and disconnect. */
export function WalletButton() {
  const client = useClient<AppClient>();
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const status = useWalletStatus(client);
  const connect = useConnect(client);
  const disconnect = useDisconnect(client);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // Close the menu on a click outside it or on Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const address = connected?.account.address;
  const failed = connect.error != null || disconnect.error != null;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`rounded-lg px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
          address
            ? "border border-border-low font-mono hover:bg-cream"
            : "bg-foreground text-background hover:opacity-90"
        }`}
      >
        {address
          ? short(address)
          : status === "disconnected"
            ? "Connect wallet"
            : "Connecting…"}
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-10 mt-2 w-60 rounded-xl border border-border-low bg-card p-2 text-sm shadow-lg"
        >
          {address ? (
            <>
              <p className="px-2 py-1 text-xs text-muted">
                {connected.wallet.name} · devnet
              </p>
              <p className="break-all px-2 pb-2 font-mono text-xs">{address}</p>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard.writeText(address);
                  setOpen(false);
                }}
                className="block w-full rounded-lg px-2 py-1.5 text-left transition hover:bg-cream cursor-pointer"
              >
                Copy address
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  disconnect.dispatch();
                  setOpen(false);
                }}
                className="block w-full rounded-lg px-2 py-1.5 text-left transition hover:bg-cream cursor-pointer"
              >
                Disconnect
              </button>
            </>
          ) : (
            <>
              <p className="px-2 py-1 text-xs text-muted">
                Connect a devnet wallet
              </p>
              {wallets.length === 0 && (
                <p className="px-2 py-1.5 text-muted">
                  No Solana wallet found in this browser.
                </p>
              )}
              {wallets.map((wallet) => (
                <button
                  key={wallet.name}
                  type="button"
                  role="menuitem"
                  disabled={status !== "disconnected"}
                  onClick={() => {
                    connect.dispatch(wallet);
                    setOpen(false);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-cream cursor-pointer disabled:cursor-default disabled:opacity-50"
                >
                  {wallet.icon && (
                    <img src={wallet.icon} alt="" className="h-5 w-5 rounded" />
                  )}
                  {wallet.name}
                </button>
              ))}
            </>
          )}
          {failed && (
            <p className="px-2 py-1.5 text-xs text-red-500">
              Wallet request failed. Try again.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
