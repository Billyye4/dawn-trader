// The Dawn mark: a sun two-thirds risen with a halo, above a solid horizon,
// with ripples below. Colors come from CSS tokens: the sun and glow use the
// logo tokens (the theme's colors unless a separate logo palette is chosen),
// and the horizon uses the theme's ink, so it follows light/dark mode too.
//
// Below 24px the halo becomes too thin to see, so the compact variant drops it.

type DawnLogoProps = {
  /** Rendered height of the mark in pixels. */
  size?: number;
  /** Show the "Dawn" wordmark next to the mark. */
  wordmark?: boolean;
  className?: string;
};

const COMPACT_BELOW = 24;

export function DawnMark({ size = 32 }: { size?: number }) {
  const compact = size < COMPACT_BELOW;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
      className="shrink-0"
    >
      <g transform="translate(0 -3)">
        {!compact && (
          <path
            d="M13.27,37 A20,20 0 1 1 50.73,37"
            fill="none"
            stroke="var(--dawn-logo-glow)"
            strokeWidth={3}
          />
        )}
        <path d="M19.88,37 A14,14 0 1 1 44.12,37 Z" fill="var(--dawn-logo-sun)" />
        <line
          x1={5}
          y1={42}
          x2={59}
          y2={42}
          stroke="var(--dawn-ink)"
          strokeWidth={compact ? 6 : 5}
          strokeLinecap="round"
        />
        <g stroke="var(--dawn-logo-glow)" strokeWidth={compact ? 6 : 5} strokeLinecap="round">
          <line x1={18} y1={51} x2={46} y2={51} />
          <line x1={26} y1={59} x2={38} y2={59} />
        </g>
      </g>
    </svg>
  );
}

export function DawnLogo({ size = 40, wordmark = true, className = "" }: DawnLogoProps) {
  return (
    <span
      className={`inline-flex items-center gap-2 text-foreground ${className}`}
      role="img"
      aria-label="Dawn"
    >
      <DawnMark size={size} />
      {wordmark && (
        <span
          aria-hidden="true"
          className="font-medium tracking-tight"
          style={{ fontSize: size * 0.6, lineHeight: 1 }}
        >
          Dawn
        </span>
      )}
    </span>
  );
}
