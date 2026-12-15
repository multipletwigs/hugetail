import { useEffect, useState, type ReactNode } from "react";
import { subscribeState, type AppState } from "./api";
import { num } from "./format";
import { ProtocolAnimation } from "./ProtocolAnimation";
import { ShortWalkthrough } from "./ShortWalkthrough";
import { BandGauge, Logo } from "./ui";

const APP_URL = "/app";

function Container({
  children,
  className = "",
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={`mx-auto w-full max-w-7xl px-6 sm:px-10 ${className}`}>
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
          ? "bg-fg text-panel hover:opacity-85"
          : "border border-line-strong text-fg hover:bg-hover"
      }`}
    >
      {children}
    </a>
  );
}

/**
 * From tablet width up, each section fills the screen below the 56px sticky header and centres
 * its content, so one section shows at a time. Taller content still grows the section.
 */
const FULL_SCREEN =
  "md:flex md:min-h-[calc(100svh-3.5rem)] md:flex-col md:justify-center";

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
    <section id={id} className={`scroll-mt-14 border-t py-20 ${FULL_SCREEN}`}>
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
    name: "Leveraged Earn",
    tone: "text-dim",
    terms: "35% of T-bill yield",
    body: "Your deposit earns a share of the yield on the whole short pool, including the stock sale proceeds. If the stock rallies, short holders take losses first. Leveraged Earn can then lose some or all of its principal.",
  },
];

const CONTROLS = [
  {
    title: "Stale prices are rejected",
    body: "Trades and rebalances fail if the on-chain price is more than about 60 seconds old.",
  },
  {
    title: "Emergency deleveraging",
    body: "If the short pool's collateral falls below 130%, the keeper repays debt to bring it back toward 160%. If short equity is nearly gone, the keeper attempts a full close. A price gap or failed swap can still leave unpaid debt.",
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
    // The landing page loads lazily, after the browser's initial fragment lookup.
    if (window.location.hash) {
      document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
    }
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
          <a href="/" aria-label="Hugetail home">
            <Logo size={21} />
          </a>
          <nav
            aria-label="Primary"
            className="flex items-center gap-3 text-[14px] lg:gap-7"
          >
            <a href="#how" className="hidden text-dim hover:text-fg md:inline">
              How it works
            </a>
            <a
              href="#tranches"
              className="hidden text-dim hover:text-fg md:inline"
            >
              Tokens
            </a>
            <a
              href="#shorting"
              className="text-dim hover:text-fg max-[355px]:hidden"
            >
              Shorting
            </a>
            <a
              href="#rebalancing"
              className="hidden text-dim hover:text-fg md:inline"
            >
              Rebalancing
            </a>
            <a href="#risk" className="hidden text-dim hover:text-fg md:inline">
              Risk
            </a>
            <a
              href={APP_URL}
              className="inline-flex h-9 items-center bg-fg px-4 font-medium text-panel hover:opacity-85"
            >
              Launch app
            </a>
          </nav>
        </Container>
      </header>

      <main>
        <section className={`py-16 lg:py-24 ${FULL_SCREEN}`}>
          <Container className="grid items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-14">
            <div>
              <h1 className="font-display text-[40px] leading-[1.08] font-medium tracking-[-0.03em] sm:text-[52px]">
                Leveraged stock exposure, without margin calls.
              </h1>
              <p className="mt-6 max-w-xl text-[18px] leading-relaxed text-dim">
                Hugetail turns a tokenized stock on Solana into four tokens: a
                leveraged long, a leveraged short and two yield tranches. The
                pools rebalance themselves, so no holder is liquidated
                individually.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <ButtonLink href={APP_URL} primary>
                  Launch app
                </ButtonLink>
                <ButtonLink href="#how">How it works</ButtonLink>
              </div>
            </div>
            <div id="how" className="scroll-mt-20">
              <ProtocolAnimation />
            </div>
          </Container>
        </section>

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
          id="shorting"
          title="What happens to a $50 short?"
          lead="Your $50 buys the entire short position in this example. The pool owes one $100 share, so you start at 2× exposure. Change the price to see when the keeper, an automated trader, steps in."
        >
          <ShortWalkthrough />
          <a
            className="mt-6 inline-block text-sm font-medium underline underline-offset-4"
            href="/hugetail-and-hylo.html"
          >
            Compare Hugetail and Hylo on Solana →
          </a>
        </Section>

        <Section
          id="rebalancing"
          title="How the keeper manages leverage."
          lead="Leverage normally comes with a liquidation engine. Hugetail replaces it with pooled positions: a keeper watches each pool and trades it back toward target, so holders are never margin-called one by one."
        >
          <figure className="border p-6 sm:p-8">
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

        <section className={`border-t py-20 ${FULL_SCREEN}`}>
          <Container className="flex flex-wrap items-center justify-between gap-6">
            <div>
              <h2 className="font-display text-[28px] font-medium tracking-[-0.02em]">
                Try it with test funds.
              </h2>
              <p className="mt-2 max-w-xl text-[16px] leading-relaxed text-dim">
                Hugetail is an unaudited prototype. It runs on test clusters,
                such as Solana devnet or a local Surfpool fork, or in paper mode.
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
