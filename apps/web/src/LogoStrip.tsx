import type { ReactNode } from "react";
import aaplx from "./assets/stocks/aaplx.png";
import crclx from "./assets/stocks/crclx.png";
import googlx from "./assets/stocks/googlx.png";
import metax from "./assets/stocks/metax.png";
import nvdax from "./assets/stocks/nvdax.png";
import qqqx from "./assets/stocks/qqqx.png";
import spyx from "./assets/stocks/spyx.png";
import tslax from "./assets/stocks/tslax.png";

const STOCKS = [
  { id: "nvdax", symbol: "NVDAx", logo: nvdax },
  { id: "aaplx", symbol: "AAPLx", logo: aaplx },
  { id: "tslax", symbol: "TSLAx", logo: tslax },
  { id: "spyx", symbol: "SPYx", logo: spyx },
  { id: "qqqx", symbol: "QQQx", logo: qqqx },
  { id: "googlx", symbol: "GOOGLx", logo: googlx },
  { id: "metax", symbol: "METAx", logo: metax },
  { id: "crclx", symbol: "CRCLx", logo: crclx },
];

/**
 * A row that scrolls without end. It holds two equal halves and moves by one half, so the loop has
 * no visible jump. `repeat` fills each half when the list is shorter than the row.
 */
function Marquee({
  label,
  repeat = 1,
  children,
}: {
  label: string;
  repeat?: number;
  children: ReactNode;
}) {
  return (
    <div className="marquee" role="group" aria-label={label}>
      <div className="marquee-track">
        {Array.from({ length: repeat * 2 }, (_, i) => (
          <ul key={i} aria-hidden={i > 0} className="flex shrink-0 items-center">
            {children}
          </ul>
        ))}
      </div>
    </div>
  );
}

/** The supported stocks, in grey so they stay quieter than the headline. */
export function LogoStrip() {
  return (
    <div>
      <p className="mb-6 text-center text-[14px] text-dim">Supported stocks</p>
      <Marquee label="Supported stocks" repeat={2}>
        {STOCKS.map((s) => (
          <li key={s.id} className="flex items-center gap-3 pr-14 whitespace-nowrap text-dim">
            <img
              src={s.logo}
              alt=""
              width={32}
              height={32}
              className="h-8 w-8 rounded-full opacity-75 grayscale"
            />
            <span className="text-[20px] font-medium tracking-[-0.01em]">{s.symbol}</span>
          </li>
        ))}
      </Marquee>
    </div>
  );
}
