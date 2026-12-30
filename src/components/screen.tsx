import type { ReactNode } from "react";

// Building blocks shared by the screens, following the visual rules in
// docs/DESIGN.md: soft rounded panels, round symbol badges, rows instead of
// ruled tables, and an empty state that says what fills it.

export function Panel({
  title,
  action,
  children,
  className = "",
  labelledBy,
}: {
  title?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  labelledBy?: string;
}) {
  return (
    <section
      aria-labelledby={title ? labelledBy : undefined}
      className={`flex flex-col gap-3 rounded-[22px] border border-muted-foreground/10 bg-card p-[22px] ${className}`}
    >
      {(title || action) && (
        <div className="flex items-baseline justify-between gap-3">
          {title && (
            <h2 id={labelledBy} className="scroll-mt-16 text-[15px] font-medium">
              {title}
            </h2>
          )}
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

export function SymbolBadge({ symbol, size = 44 }: { symbol: string; size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: symbol.length > 4 ? 10 : 12 }}
      className="grid shrink-0 place-items-center rounded-full bg-accent font-semibold tracking-tight"
    >
      {symbol}
    </span>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-2xl bg-background/60 px-5 py-6 text-sm">
      <strong className="font-medium">{title}</strong>
      {children && <div className="leading-relaxed text-muted-foreground">{children}</div>}
    </div>
  );
}

/** Profit and loss color, for text that already carries its sign. */
export function pnlClass(value: number): string {
  if (value > 0) return "text-gain";
  if (value < 0) return "text-loss";
  return "text-muted-foreground";
}

/** A screen that later phases fill in. Says what it will show and when. */
export function Placeholder({
  title,
  phase,
  children,
}: {
  title: string;
  phase: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-[40px] leading-none font-light tracking-tight">{title}</h1>
      <Panel>
        <span className="self-start rounded-full bg-primary/12 px-2.5 py-1 text-sm text-glow">Arrives in {phase}</span>
        <div className="max-w-prose space-y-2 leading-relaxed text-muted-foreground">{children}</div>
      </Panel>
    </div>
  );
}
