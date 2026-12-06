import { createClient } from "@solana/kit";
import { walletSigner } from "@solana/kit-plugin-wallet";
import { ClientProvider } from "@solana/react";
import type { PropsWithChildren } from "react";

const client = createClient().use(walletSigner({ chain: "solana:devnet" }));
export type AppClient = typeof client;

export function Providers({ children }: PropsWithChildren) {
  return <ClientProvider client={client}>{children}</ClientProvider>;
}
