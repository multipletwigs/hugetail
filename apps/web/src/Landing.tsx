import { useEffect, useState, type ReactNode } from "react";
import { subscribeState, type AppState, type PoolHealth } from "./api";
import { age, num } from "./format";
import { useNow } from "./hooks";
import { HeroWaves } from "./HeroWaves";
import { LogoStrip } from "./LogoStrip";
import { ProtocolAnimation } from "./ProtocolAnimation";
import { BandGauge, DataCredit, Logo } from "./ui";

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
    body: "Long holders pay Earn holders a 6% annual fee on the amount they borrow to buy stock. The keeper rebalances the pool to keep exposure near 3×.",
  },
  {
    pool: "Long pool",
    token: "htUSD",
    name: "Earn",
    tone: "text-dim",
    terms: "Financing fees + yield share",
    body: "Earn holders receive financing fees from Long and half of the short pool’s yield. Long holders absorb stock losses first. Larger losses can reduce your principal.",
  },
  {
    pool: "Short pool",
    token: "xRWA-S",
    name: "Short",
    tone: "text-down",
    terms: "Targets 1.5× to 2.5× short",
    body: "The short pool borrows stock from the long pool, sells it and earns yield on the proceeds. The leverage target follows volatility. Actual leverage can drift between rebalances.",
  },
  {
    pool: "Short pool",
    token: "xhtUSD",
    name: "Leveraged Earn",
    tone: "text-dim",
    terms: "35% of pool yield",
    body: "Leveraged Earn holders split 35% of the yield the short pool earns on deposits and stock sale proceeds. If the stock rises, short holders take losses first. You can then lose some or all of your principal.",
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
    body: "If the long pool can’t repay Earn holders in full, each htUSD token takes the same share of the loss, even if you redeem early.",
  },
];

function PoolGauge({
  name,
  pool,
  leverage,
  target,
  children,
}: {
  name: "Long" | "Short";
  pool: PoolHealth;
  leverage: number | null;
  target: number;
  children: ReactNode;
}) {
  return (
    <figure className="bg-panel p-6 sm:p-8">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-display text-[20px] font-medium">
          {name} pool
        </span>
        <span className="text-sm text-dim">
          Target <span className="num">{pool.targetCrPct}%</span>
        </span>
      </figcaption>
      <div className="mt-5 flex items-baseline justify-between gap-2">
        <span className="text-sm text-dim">Collateral ratio</span>
        <span className="num text-2xl font-medium">
          {pool.crPct === null ? "—" : `${num(pool.crPct, 1)}%`}
        </span>
      </div>
      <div className="mt-3">
        <BandGauge
          value={pool.crPct}
          lower={pool.lowerCrPct}
          target={pool.targetCrPct}
          upper={pool.upperCrPct}
        />
      </div>
      <div className="mt-6 flex flex-wrap items-baseline justify-between gap-2 border-y py-2.5 text-sm">
        <span className="text-dim">Leverage</span>
        <span>
          <span className="num">
            {leverage === null ? "—" : `${num(leverage)}×`}
          </span>
          <span className="text-muted">
            {" / "}
            <span className="num">{num(target)}×</span> target
          </span>
        </span>
      </div>
      <p className="mt-5 text-[15px] leading-relaxed text-dim">{children}</p>
    </figure>
  );
}

function FeedStatus({ ts, live }: { ts: number; live: boolean }) {
  const now = useNow();
  return live && now / 1000 - ts <= 60 ? (
    <span className="text-up">Live</span>
  ) : (
    <>Updated {age(ts, now)} ago</>
  );
}

export default function Landing() {
  const [state, setState] = useState<AppState | null>(null);
  const [live, setLive] = useState(false);
  useEffect(() => {
    document.title =
      "Hugetail · Leveraged tokenized stocks without margin calls";
    // The landing page loads lazily, after the browser's initial fragment lookup.
    if (window.location.hash) {
      document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
    }
    return subscribeState(setState, setLive);
  }, []);

  const first = state?.markets[0];
  const long = first?.longPool ?? {
    crPct: 150,
    lowerCrPct: 135,
    targetCrPct: 150,
    upperCrPct: 165,
  };
  const short = first?.shortPool ?? {
    crPct: 175,
    lowerCrPct: 150,
    targetCrPct: 175,
    upperCrPct: 205,
  };
  const longTarget = long.targetCrPct / (long.targetCrPct - 100);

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
        <section className={`relative isolate overflow-hidden py-16 lg:py-12 ${FULL_SCREEN}`}>
          <HeroWaves />
          <Container className="grid items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-14">
            <div>
              <h1 className="font-display text-[40px] leading-[1.08] font-medium tracking-[-0.03em] sm:text-[52px]">
                Leveraged stock exposure, without margin calls.
              </h1>
              <p className="mt-6 font-display text-[21px] leading-snug font-medium tracking-[-0.02em] text-balance sm:text-[24px]">
                The leveraged ETF experience, on Solana.
              </p>
              <p className="mt-3 max-w-xl text-[18px] leading-relaxed text-dim">
                Go long or short on tokenized stocks, or earn yield by providing
                capital to the pools.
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
          <Container className="mt-14 lg:mt-16">
            <LogoStrip />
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
          id="rebalancing"
          title="How the keeper manages leverage."
          lead="Most leveraged ETFs reset daily. Hugetail’s keeper uses Coingecko prices to decide when to rebalance each pool. It checks Long’s collateral ratio against a fixed range and Short’s leverage against a range that shifts with volatility."
        >
          <div className="mb-2 flex flex-wrap justify-between gap-2 text-sm text-muted">
            <span>
              {first ? (
                <>
                  <span className="font-medium text-fg">{first.symbol}</span>
                  {" · "}
                  {first.price.shockPct ? (
                    "Simulated move"
                  ) : (
                    <FeedStatus ts={first.price.updatedTs} live={live} />
                  )}
                </>
              ) : (
                "Example ratios and leverage"
              )}
            </span>
            {first && <DataCredit />}
          </div>
          <div className="grid gap-px border bg-line sm:grid-cols-2">
            <PoolGauge
              name="Long"
              pool={long}
              leverage={
                first?.tranches.long.navUsd === 0
                  ? null
                  : (first?.tranches.long.leverage ?? longTarget)
              }
              target={longTarget}
            >
              At {long.targetCrPct}% collateral, Long has about{" "}
              {Number(longTarget.toFixed(2))}× leverage. If the ratio falls
              below {long.lowerCrPct}%, the keeper sells shares to raise cash.
              Above {long.upperCrPct}%, it uses available cash to buy shares. In
              between, it leaves the pool alone.
            </PoolGauge>
            <PoolGauge
              name="Short"
              pool={short}
              leverage={
                first?.tranches.short.navUsd === 0
                  ? null
                  : (first?.tranches.short.leverage ?? 2)
              }
              target={first?.tranches.short.targetLeverage ?? 2}
            >
              Short targets ${short.targetCrPct} in collateral for every $100 of
              stock it owes. The keeper checks that ratio for emergencies.
              Higher volatility lowers the leverage target. If leverage rises
              above its range, the keeper buys back shares to reduce debt. Below
              the range, it can borrow and sell more shares within pool limits.
            </PoolGauge>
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

        <section className={`border-t py-20 ${FULL_SCREEN}`}>
          <Container className="flex flex-wrap items-center justify-between gap-6">
            <div>
              <h2 className="font-display text-[28px] font-medium tracking-[-0.02em]">
                Try it with test funds.
              </h2>
              <p className="mt-2 max-w-xl text-[16px] leading-relaxed text-dim">
                Hugetail is an unaudited prototype. It runs on test clusters,
                such as Solana devnet or a local Surfpool fork, or in paper
                mode. Deposits are held in USDC. The demo uses oracle prices to
                simulate stock positions and yield on collateral.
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
