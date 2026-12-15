import { usd } from "./format";
import { useNow } from "./hooks";
import type { WalletAccount } from "./useWalletAccount";

type FundingProps = { wallet: WalletAccount; amount: number };

export function DemoStart({ wallet, amount }: FundingProps) {
  return (
    <div className="flex flex-col gap-3 border border-up/25 bg-up/5 p-3">
      <div className="flex items-center gap-2 text-up">
        <svg
          aria-hidden="true"
          width="17"
          height="17"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        >
          <path d="M4 6h15a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a3 3 0 0 1-3-3V6a2 2 0 0 1 2-2l13-2v4" />
          <path d="M21 10h-5a3 3 0 0 0 0 6h5M16 13h1" />
        </svg>
        <span className="label text-up">Demo wallet</span>
      </div>
      <div>
        <p className="mb-1 flex items-baseline gap-1.5">
          <span className="num text-2xl font-semibold">{usd(amount, 0)}</span>
          <span className="text-xs font-medium text-dim">test USDC</span>
        </p>
        <p className="text-xs leading-relaxed text-dim">
          Your demo wallet comes with test SOL for fees. Trade without a wallet
          extension.
        </p>
      </div>
      <button
        type="button"
        disabled={wallet.busy}
        onClick={wallet.startDemo}
        className="h-9 bg-up text-[13px] font-semibold text-bg hover:opacity-90 disabled:opacity-60"
      >
        {wallet.busy ? "Preparing wallet…" : "Use demo wallet"}
      </button>
      <p className="text-[11px] leading-relaxed text-muted">
        Saved in this browser. Test funds only. Clearing site data removes access.
      </p>
      {wallet.error && (
        <p role="alert" className="text-xs text-down">
          {wallet.error}
        </p>
      )}
    </div>
  );
}

export function FaucetButton({
  wallet,
  amount,
  primary = false,
}: FundingProps & { primary?: boolean }) {
  const now = useNow();
  const wait = Math.max(
    0,
    Math.ceil(((wallet.balances?.faucetReadyAt ?? 0) - now) / 1000)
  );
  return (
    <button
      type="button"
      disabled={wallet.busy || !wallet.balances || wait > 0}
      onClick={wallet.faucet}
      title="Add test USDC and top up SOL for fees when low"
      className={
        primary
          ? "h-9 w-full bg-up text-[13px] font-semibold text-bg hover:opacity-90 disabled:opacity-60"
          : "text-[11px] font-medium text-info hover:underline disabled:text-muted disabled:no-underline"
      }
    >
      {wallet.busy
        ? "Funding…"
        : wait > 0
          ? `Refill in ${wait}s`
          : `Get ${usd(amount, 0)} test USDC`}
    </button>
  );
}
