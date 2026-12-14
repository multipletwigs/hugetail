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
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Closing from inside the menu hands focus back to the button, so keyboard users keep their place.
  const closeMenu = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  // Close the menu on a click outside it or on Escape.
  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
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
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`h-7 px-3 text-xs font-medium transition-colors ${
          address
            ? "num border border-line-strong text-dim hover:bg-hover hover:text-fg"
            : "bg-accent font-semibold text-bg hover:opacity-90"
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
          className="absolute right-0 z-20 mt-1 w-64 border border-line-strong bg-raised p-1 text-xs shadow-2xl shadow-black/60"
        >
          {address ? (
            <>
              <p className="label px-2 py-1.5">
                {connected.wallet.name} · devnet
              </p>
              <p className="num break-all px-2 pb-2 text-dim">{address}</p>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard.writeText(address);
                  closeMenu();
                }}
                className="block w-full px-2 py-1.5 text-left transition-colors hover:bg-hover"
              >
                Copy address
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  disconnect.dispatch();
                  closeMenu();
                }}
                className="block w-full px-2 py-1.5 text-left transition-colors hover:bg-hover"
              >
                Disconnect
              </button>
            </>
          ) : (
            <>
              <p className="label px-2 py-1.5">Connect a devnet wallet</p>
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
                    closeMenu();
                  }}
                  className="flex w-full items-center gap-2 px-2 py-1.5 text-left transition-colors hover:bg-hover disabled:opacity-50"
                >
                  {wallet.icon && (
                    <img src={wallet.icon} alt="" className="h-4 w-4" />
                  )}
                  {wallet.name}
                </button>
              ))}
            </>
          )}
          {failed && (
            <p className="px-2 py-1.5 text-down">
              Wallet request failed. Try again.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
