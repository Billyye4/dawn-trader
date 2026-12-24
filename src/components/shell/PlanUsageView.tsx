import { Gauge } from "lucide-react";
import { HIGH_PCT, highestPct, type DawnUse, type LimitState, type PlanLimits, type SpanUse } from "@/lib/dashboard/claude-use";
import { ago, compactTokens, etSoon } from "@/lib/format";

// The usage bar in the header and its popup. PlanUsage loads the numbers.

const GAP: Record<Exclude<LimitState["state"], "read">, string> = {
  reset: "Reset, waiting for a new reading",
  unreported: "Not reported",
  waiting: "Shows after Dawn's next price update",
};
const spoken = (name: string, l: LimitState) => `${name} ${l.state === "read" ? `${l.pct}% used` : GAP[l.state].toLowerCase()}`;
const high = (l: LimitState) => l.state === "read" && l.pct >= HIGH_PCT;

function Bar({ limit, className }: { limit: LimitState; className: string }) {
  const pct = limit.state === "read" ? Math.min(100, limit.pct) : 0;
  return (
    <span aria-hidden="true" className={`inline-block h-1.5 overflow-hidden rounded-full bg-muted-foreground/25 ${className}`}>
      <span className={`block h-full rounded-full ${high(limit) ? "bg-loss" : "bg-primary"}`} style={{ width: `${pct}%` }} />
    </span>
  );
}

function Short({ name, limit }: { name: string; limit: LimitState }) {
  return (
    <span className={`inline-flex items-center gap-1.5 ${limit.state === "read" && limit.old ? "opacity-60" : ""}`}>
      <span className="text-muted-foreground">{name}</span>
      <Bar limit={limit} className="w-9" />
      <span className={high(limit) ? "font-medium text-loss" : ""}>{limit.state === "read" ? `${limit.pct}%` : "—"}</span>
    </span>
  );
}

function Detail({ name, limit, now }: { name: string; limit: LimitState; now: Date }) {
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex justify-between gap-3">
        <span>{name}</span>
        {limit.state === "read" && <span className={high(limit) ? "font-medium text-loss" : "font-medium"}>{limit.pct}% used</span>}
      </p>
      <Bar limit={limit} className="w-full" />
      <p className="text-xs text-muted-foreground">
        {limit.state === "read" ? `Resets ${etSoon(limit.resetsAt, now)} · read ${ago(limit.readAt, now)}` : GAP[limit.state]}
      </p>
    </div>
  );
}

const tokens = (s: SpanUse) => (s.tokens === null ? "not counted" : compactTokens(s.tokens));

export function PlanUsageView({ limits, dawn, now }: { limits: PlanLimits; dawn: Pick<DawnUse, "fiveHours" | "sevenDays">; now: Date }) {
  const { five_hour: five, seven_day: week } = limits;
  const top = highestPct(limits);
  const near = high(five) || high(week);
  return (
    <>
      <button
        type="button"
        popoverTarget="plan-usage"
        aria-label={`Claude plan: ${spoken("5-hour limit", five)}, ${spoken("weekly limit", week)}`}
        title="Claude plan usage"
        data-testid="plan-usage-button"
        style={{ anchorName: "--plan-usage" }}
        className="inline-flex h-11 items-center gap-3 rounded-full px-3 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="hidden items-center gap-3 sm:inline-flex">
          <Short name="5h" limit={five} />
          <Short name="Week" limit={week} />
        </span>
        <span className={`inline-flex items-center gap-1.5 sm:hidden ${near ? "font-medium text-loss" : ""}`}>
          <Gauge aria-hidden="true" className="size-[18px]" strokeWidth={1.8} />
          {top === null ? "—" : `${top}%`}
        </span>
      </button>
      <div
        id="plan-usage"
        popover="auto"
        data-testid="plan-usage"
        // Just under its button, wherever a banner or a wrapped header puts it. Older browsers use the class.
        style={{ positionAnchor: "--plan-usage", top: "calc(anchor(bottom, 64px) + 8px)" }}
        className="inset-auto top-[72px] right-5 m-0 w-80 max-w-[calc(100vw-2.5rem)] rounded-[20px] border border-muted-foreground/15 bg-card p-[18px] text-sm text-foreground shadow-[0_16px_48px_rgba(0,0,0,0.4)] sm:right-[max(2rem,calc((100vw-1120px)/2+2rem))]"
      >
        <strong className="font-medium">Your Claude plan</strong>
        <div className="mt-3 flex flex-col gap-3.5">
          <Detail name="5-hour limit" limit={five} now={now} />
          <Detail name="Weekly limit" limit={week} now={now} />
        </div>
        {near && (
          <p className="mt-3 leading-relaxed text-loss">
            When a limit is reached, Dawn&apos;s price updates could stop, or use paid credits if you have them turned on.
          </p>
        )}
        <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
          Everything you use Claude for, not only Dawn. Dawn reads it when it updates prices, so it can be behind.
        </p>
        <div className="mt-4 border-t border-muted-foreground/15 pt-3">
          <strong className="font-medium">Dawn&apos;s part</strong>
          <dl className="mt-2 flex flex-col gap-1">
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Last 5 hours</dt><dd>{tokens(dawn.fiveHours)}{dawn.fiveHours.tokens !== null && " tokens"}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Last 7 days</dt><dd>{tokens(dawn.sevenDays)}{dawn.sevenDays.tokens !== null && " tokens"}</dd></div>
          </dl>
        </div>
      </div>
    </>
  );
}
