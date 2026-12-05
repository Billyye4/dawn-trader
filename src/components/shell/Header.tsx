import Link from "next/link";
import { Power } from "lucide-react";
import { DawnLogo } from "@/components/DawnLogo";
import { SessionPill } from "./SessionPill";

// The header on every screen (docs/DESIGN.md, "Layout"): logo, session,
// auto-trading status, and the kill switch.
//
// Nothing can place an order until the phase 5 executor exists, so the kill
// switch has nothing to stop yet. It's shown where it will live, and opens a
// note saying so (a native popover, so it needs no client JavaScript).

export function Header() {
  return (
    <header className="relative mx-auto flex w-full max-w-[1120px] flex-wrap items-center gap-x-3.5 gap-y-2.5 px-5 pt-5 sm:px-8">
      <Link
        href="/"
        aria-label="Dawn, Today"
        className="mr-1.5 inline-flex items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <DawnLogo size={28} wordmark />
      </Link>
      <SessionPill />
      <Link
        href="/settings"
        className="inline-flex min-h-8 items-center rounded-full bg-card px-3 text-sm text-foreground/85 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      >
        Auto-trading off
      </Link>
      <span className="flex-1" />
      <button
        type="button"
        popoverTarget="kill-switch-note"
        aria-label="Kill switch"
        title="Kill switch"
        className="grid size-11 place-items-center rounded-full border border-loss/50 text-loss outline-none hover:bg-loss/10 focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Power aria-hidden="true" className="size-[18px]" strokeWidth={2} />
      </button>
      <div
        id="kill-switch-note"
        popover="auto"
        className="inset-auto top-[72px] right-5 m-0 w-80 max-w-[calc(100vw-2.5rem)] rounded-[20px] border border-muted-foreground/15 bg-card p-[18px] text-sm text-foreground shadow-[0_16px_48px_rgba(0,0,0,0.4)] sm:right-[max(2rem,calc((100vw-1120px)/2+2rem))]"
      >
        <strong className="font-medium">Nothing to stop yet</strong>
        <p className="mt-2 leading-relaxed text-muted-foreground">
          Dawn can&apos;t place orders until the executor arrives in phase 5. From then on, this button
          stops agent runs and new entries at once, with no PIN, while exits keep running.
        </p>
      </div>
    </header>
  );
}
