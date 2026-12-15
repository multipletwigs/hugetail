// The green and red line waves from the link preview image (public/og-image.png), drawn as vectors
// so they stay sharp at every size and follow the theme colours.

/** Two edge curves with the same shape: every line in a wave is a blend of these points. */
const EDGE_A = [-10, 130, 60, 70, 90, 8, 150, 8, 210, 8, 240, 42, 290, 24, 330, 10, 350, -5, 365, -20];
const EDGE_B = [-10, 350, 50, 250, 60, 62, 165, 56, 235, 52, 285, 98, 350, 96, 420, 94, 470, 30, 515, -20];
const LINES = 34;

const WAVE = Array.from({ length: LINES }, (_, i) => {
  const t = i / (LINES - 1);
  const p = EDGE_A.map((a, k) => (a + (EDGE_B[k]! - a) * t).toFixed(1));
  const pair = (k: number) => `${p[k]} ${p[k + 1]}`;
  const curve = (k: number) => `C${pair(k)} ${pair(k + 2)} ${pair(k + 4)}`;
  return `M${pair(0)}${curve(2)}${curve(8)}${curve(14)}`;
}).join("");

/** Still lines that fade at both ends, with a soft glow behind them. */
function Wave({ id, color, transform }: { id: string; color: string; transform?: string }) {
  return (
    <g transform={transform}>
      <defs>
        <linearGradient id={`${id}-fade`} gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="500" y2="0">
          <stop offset="0" stopColor={color} stopOpacity="0.12" />
          <stop offset="0.35" stopColor={color} stopOpacity="0.5" />
          <stop offset="0.7" stopColor={color} stopOpacity="0.3" />
          <stop offset="1" stopColor={color} stopOpacity="0.03" />
        </linearGradient>
        <radialGradient id={`${id}-glow`}>
          <stop offset="0" stopColor={color} stopOpacity="0.16" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="130" cy="50" rx="270" ry="170" fill={`url(#${id}-glow)`} />
      <path d={WAVE} stroke={`url(#${id}-fade)`} strokeWidth="0.45" />
    </g>
  );
}

/**
 * Decoration behind the hero. The red wave is the green one turned by 180 degrees, and moved down
 * so it passes below the stock names.
 */
export function HeroWaves() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 800 420"
      preserveAspectRatio="xMidYMid slice"
      className="pointer-events-none absolute inset-0 -z-10 h-full w-full opacity-50 md:opacity-100"
      fill="none"
    >
      <Wave id="wave-up" color="var(--up)" />
      <Wave id="wave-down" color="var(--down)" transform="translate(34 44) rotate(180 400 210)" />
    </svg>
  );
}
