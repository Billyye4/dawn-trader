import { useId } from "react";

// A line over a soft fade (docs/DESIGN.md, "Visual rules"), drawn as plain SVG
// on the server: the account value on Today and the 30-day lines on Markets.

export function linePath(values: number[], width: number, height: number, pad = 2): string {
  if (values.length === 0) return "";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  return values
    .map((v, i) => {
      const x = values.length > 1 ? i * step : width / 2;
      const y = pad + (1 - (v - min) / span) * (height - 2 * pad);
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export function AreaLine({
  values,
  label,
  height = 180,
  className = "",
  color = "var(--dawn-sun)",
  fade = true,
}: {
  values: number[];
  label: string;
  height?: number;
  className?: string;
  color?: string;
  fade?: boolean;
}) {
  const id = useId();
  const W = 1000;
  if (values.length < 2) return null;
  const line = linePath(values, W, height, fade ? 6 : 2);
  return (
    <svg
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      className={`block w-full ${className}`}
      style={{ height }}
    >
      {fade && (
        <>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={color} stopOpacity="0.28" />
              <stop offset="1" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={`${line} L${W},${height} L0,${height} Z`} fill={`url(#${id})`} />
        </>
      )}
      <path d={line} fill="none" stroke={color} strokeWidth={fade ? 2.5 : 1.75} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
