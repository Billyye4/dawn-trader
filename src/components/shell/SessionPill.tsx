"use client";

import { useSyncExternalStore } from "react";
import { sessionLabel } from "@/lib/market-session";

// The label depends on the clock, so it's computed in the browser (the server
// renders an empty pill) and rechecked every 30 seconds.

function subscribe(onChange: () => void) {
  const timer = setInterval(onChange, 30_000);
  return () => clearInterval(timer);
}

function getSnapshot(): string {
  const { open, text } = sessionLabel(new Date());
  return `${open ? "1" : "0"}${text}`;
}

function getServerSnapshot(): string | null {
  return null;
}

export function SessionPill() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const open = snapshot?.startsWith("1") ?? false;
  return (
    <span className="inline-flex min-h-8 items-center gap-2 rounded-full bg-card px-3 text-sm text-foreground/85">
      <span
        aria-hidden="true"
        className={`size-[7px] rounded-full ${open ? "bg-primary" : "bg-muted-foreground/60"}`}
      />
      {snapshot ? snapshot.slice(1) : <span className="w-48" aria-hidden="true" />}
    </span>
  );
}
