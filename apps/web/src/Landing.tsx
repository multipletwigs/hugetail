import { useEffect, useState, type ReactNode } from "react";
import { subscribeState, type AppState, type Market } from "./api";
import { num, price } from "./format";
import { BandGauge, Logo } from "./ui";

const APP_URL = "/";

function Container({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`mx-auto w-full max-w-5xl px-6 ${className}`}>
      {children}
    </div>
  );
}

function ButtonLink({
  href,
  children,
  primary = false,
}: {
  href: string;
  children: ReactNode;
  primary?: boolean;
}) {
  return (
    <a
      href={href}
      className={`inline-flex h-11 items-center px-5 text-[15px] font-medium transition-colors ${
        primary
          ? "bg-info text-panel hover:opacity-90"
          : "border border-line-strong text-fg hover:bg-hover"
      }`}
    >
      {children}
    </a>
  );
}

function Section({
  id,
  title,
  lead,
  children,
}: {
  id: string;
  title: string;
  lead: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-16 border-t py-20">
      <Container>
        <h2 className="font-display max-w-2xl text-[32px] leading-tight font-medium tracking-[-0.02em]">
          {title}
        </h2>
        <p className="mt-4 max-w-2xl text-[17px] leading-relaxed text-dim">
          {lead}
        </p>
        <div className="mt-12">{children}</div>
      </Container>
    </section>
  );
}

/** Live markets from the API; the section is left out when the API is not reachable. */
function LiveMarkets({ markets }: { markets: Market[] }) {
  return (
    <div className="overflow-x-auto border bg-panel">
      <table className="w-full min-w-[34rem] text-left text-[14px]">
        <thead>
          <tr className="border-b text-[12px] text-muted">
            <th className="px-5 py-3 font-normal">Market</th>
            <th className="px-5 py-3 text-right font-normal">Price</th>
            <th className="px-5 py-3 text-right font-normal">Long</th>
            <th className="px-5 py-3 text-right font-normal">Short</th>
            <th className="px-5 py-3 text-right font-normal">
              Long pool collateral
            </th>
          </tr>
        </thead>
        <tbody>
          {markets.map((m) => (
            <tr key={m.id} className="border-b last:border-b-0">
              <td className="px-5 py-3.5">
                <span className="font-medium">{m.symbol}</span>
                <span className="ml-2 text-muted">{m.name}</span>
              </td>
              <td className="num px-5 py-3.5 text-right">
                ${price(m.price.oracleUsd)}
              </td>
              <td className="num px-5 py-3.5 text-right text-up">
                {num(m.tranches.long.leverage)}×
              </td>
              <td className="num px-5 py-3.5 text-right text-down">
                {num(m.tranches.short.leverage)}×
              </td>
              <td className="num px-5 py-3.5 text-right">
                {m.longPool.crPct === null
                  ? "—"
                  : `${num(m.longPool.crPct, 1)}%`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TRANCHES = [
  {
    pool: "Long pool",
    token: "xRWA-L",
    name: "Long",
    tone: "text-up",
    terms: "About 3× long",
    body: "Leveraged exposure to the stock. Leverage is financed by the senior tranche at a 6% annual fee, and the keeper rebalances the pool to keep it near 3×.",
  },
  {
    pool: "Long pool",
    token: "htUSD",
    name: "Senior",
    tone: "text-dim",
    terms: "Fee income plus T-bill yield",
    body: "A dollar token backed by the long pool's stock position, with the long tranche as its first-loss cushion. Earns the leverage fee and half of the short pool's T-bill yield.",
  },
  {
    pool: "Short pool",
    token: "xRWA-S",
    name: "Short",
    tone: "text-down",
    terms: "Targets 1.5× to 2.5× short",
    body: "Leveraged short exposure. The pool borrows stock from the long pool, sells it and holds the proceeds in tokenized T-bills. The target follows volatility, and actual leverage drifts around it between rebalances.",
  },
  {
    pool: "Short pool",
    token: "mUSDC",
    name: "Mezzanine",
    tone: "text-dim",
    terms: "35% of T-bill yield",
    body: "A buffer for the short pool. It earns a share of the pool's T-bill yield and takes losses only after short holders.",
  },
];

const STEPS = [
  {
    title: "Two pools per stock",
    body: "The long pool holds the tokenized stock. The short pool borrows part of it, sells it, and keeps the proceeds in tokenized T-bills. Each pool issues a leveraged token and a yield token.",
  },
  {
    title: "The pool rebalances, not you",
    body: "A keeper watches the long pool's collateral ratio and the short pool's leverage. When either leaves its band, the pool trades back toward target. Holders are never margin-called one by one; the whole pool adjusts.",
  },
  {
    title: "Yield flows to the cushions",
    body: "The short pool's collateral earns T-bill yield. Half goes to senior holders, 35% to mezzanine, and the rest stays with short holders. Long holders pay senior a 6% annual leverage fee.",
  },
];

const CONTROLS = [
  {
    title: "Stale prices are rejected",
    body: "Trades and rebalances fail if the on-chain price is more than about 60 seconds old.",
  },
  {
    title: "Emergency deleveraging",
    body: "If the short pool's collateral falls below 130%, the keeper repays debt to bring it back toward 160%. If short holders' equity is nearly gone, the whole position is closed.",
  },
  {
    title: "Size limits",
    body: "Deposits and pool size are capped. The caps are designed to follow an estimate of market depth; on-chain markets in this prototype use fixed caps.",
  },
  {
    title: "Losses are shared fairly",
    body: "If the long pool is ever short of its senior claim, senior redeems pro rata, so early leavers cannot push the whole loss onto the rest.",
  },
];

export default function Landing() {
  const [state, setState] = useState<AppState | null>(null);
  useEffect(() => {
    document.title =
      "Hugetail · Leveraged tokenized stocks without margin calls";
    return subscribeState(setState, () => {});
  }, []);

  const markets = state?.markets ?? [];
  const first = markets[0];
  const gauge = first?.longPool ?? {
    crPct: 150,
    lowerCrPct: 135,
    targetCrPct: 150,
    upperCrPct: 165,
  };

  return (
    <div className="min-h-screen bg-panel text-[16px] text-fg">
      <header className="sticky top-0 z-10 border-b bg-panel/90 backdrop-blur">
        <Container className="flex h-14 items-center justify-between">
          <a href="/landing" aria-label="Hugetail home">
            <Logo size={21} />
          </a>
          <nav
            aria-label="Primary"
            className="flex items-center gap-7 text-[14px]"
          >
            <a
              href="#how"
              className="hidden text-dim hover:text-info sm:inline"
            >
              How it works
            </a>
            <a
              href="#tranches"
              className="hidden text-dim hover:text-info sm:inline"
            >
              Tranches
            </a>
            <a
              href="#risk"
              className="hidden text-dim hover:text-info sm:inline"
            >
              Risk
            </a>
            <a
              href={APP_URL}
              className="inline-flex h-9 items-center bg-info px-4 font-medium text-panel hover:opacity-90"
            >
              Launch app
            </a>
          </nav>
        </Container>
      </header>

      <main>
        <section className="bg-info/[0.06] pt-24 pb-20">
          <Container>
            <h1 className="font-display max-w-3xl text-[44px] leading-[1.08] font-medium tracking-[-0.03em] sm:text-[60px]">
              Leveraged stock exposure,{" "}
              <span className="text-info">without margin calls.</span>
            </h1>
            <p className="mt-6 max-w-2xl text-[19px] leading-relaxed text-dim">
              Hugetail turns a tokenized stock on Solana into four tokens: a
              leveraged long, a leveraged short and two yield tranches. The
              pools rebalance themselves, so no holder is liquidated
              individually.
            </p>
            <div className="mt-9 flex flex-wrap gap-3">
              <ButtonLink href={APP_URL} primary>
                Launch app
              </ButtonLink>
              <ButtonLink href="#how">How it works</ButtonLink>
            </div>

            {markets.length > 0 && (
              <div className="mt-16">
                <LiveMarkets markets={markets} />
                <p className="mt-3 text-[13px] text-muted">
                  Live from the Hugetail keeper
                  {state?.chain
                    ? ` on ${state.chain.cluster}.`
                    : ", running in paper mode."}
                </p>
              </div>
            )}
          </Container>
        </section>

        <Section
          id="how"
          title="One stock, two pools, no liquidation engine."
          lead="Leverage normally comes with a liquidation engine. Hugetail replaces it with pooled positions that are rebalanced as a whole."
        >
          <ol className="grid gap-10 md:grid-cols-3">
            {STEPS.map((s, i) => (
              <li key={s.title}>
                <span className="num text-[13px] font-medium text-info">
                  0{i + 1}
                </span>
                <h3 className="mt-2 text-[18px] font-medium">{s.title}</h3>
                <p className="mt-2 text-[15px] leading-relaxed text-dim">
                  {s.body}
                </p>
              </li>
            ))}
          </ol>

          <figure className="mt-14 border p-6 sm:p-8">
            <figcaption className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-[15px] font-medium">
                Long pool collateral band
                {first ? ` · ${first.symbol}, live` : ""}
              </span>
              <span className="num text-[15px]">
                {gauge.crPct === null ? "—" : `${num(gauge.crPct, 1)}%`}
              </span>
            </figcaption>
            <div className="mt-5">
              <BandGauge
                value={gauge.crPct}
                lower={gauge.lowerCrPct}
                target={gauge.targetCrPct}
                upper={gauge.upperCrPct}
              />
            </div>
            <p className="mt-5 max-w-2xl text-[14px] leading-relaxed text-dim">
              The long pool targets 150% collateral, which gives about 3×
              leverage. It does nothing while the ratio stays between 135% and
              165%. Below the band the keeper sells stock into a cash buffer to
              return toward 150%. Above it, the keeper buys stock back with that
              buffer, if there is one.
            </p>
          </figure>
        </Section>

        <Section
          id="tranches"
          title="Four tokens for four kinds of risk."
          lead="Each market issues two leveraged tokens and two yield tokens. The yield tokens are paid for providing the cushion that makes the leverage possible."
        >
          <div className="grid gap-px border bg-line sm:grid-cols-2">
            {TRANCHES.map((t) => (
              <article key={t.token} className="bg-panel p-6 sm:p-8">
                <p className="text-[13px] text-muted">{t.pool}</p>
                <h3 className="mt-3 flex flex-wrap items-baseline gap-x-3">
                  <span className="text-[20px] font-medium">{t.name}</span>
                  <span className="num text-[14px] text-muted">{t.token}</span>
                </h3>
                <p className={`mt-1 text-[14px] font-medium ${t.tone}`}>
                  {t.terms}
                </p>
                <p className="mt-4 text-[15px] leading-relaxed text-dim">
                  {t.body}
                </p>
              </article>
            ))}
          </div>
        </Section>

        <Section
          id="risk"
          title="Built to fail slowly."
          lead="No margin calls does not mean no risk. Leveraged tokens can lose most of their value in a sharp move, and the yield tranches can take losses once their cushion is gone. These controls limit how that happens."
        >
          <dl className="grid gap-x-12 gap-y-10 sm:grid-cols-2">
            {CONTROLS.map((c) => (
              <div key={c.title}>
                <dt className="text-[17px] font-medium">{c.title}</dt>
                <dd className="mt-2 text-[15px] leading-relaxed text-dim">
                  {c.body}
                </dd>
              </div>
            ))}
          </dl>
        </Section>

        <section className="border-t bg-info/[0.06] py-20">
          <Container className="flex flex-wrap items-center justify-between gap-6">
            <div>
              <h2 className="font-display text-[28px] font-medium tracking-[-0.02em]">
                Try it with test funds.
              </h2>
              <p className="mt-2 max-w-xl text-[16px] leading-relaxed text-dim">
                Hugetail is an unaudited prototype. It runs on test clusters,
                such as a local fork of Solana mainnet, or in paper mode.
                Deposits are held in USDC, and the stock and T-bill positions
                are simulated at oracle prices.
              </p>
            </div>
            <ButtonLink href={APP_URL} primary>
              Launch app
            </ButtonLink>
          </Container>
        </section>
      </main>

      <footer className="border-t py-8">
        <Container className="flex flex-wrap items-center justify-between gap-4 text-[13px] text-muted">
          <Logo size={16} />
          <p>Prototype software. Not investment advice.</p>
        </Container>
      </footer>
    </div>
  );
}
