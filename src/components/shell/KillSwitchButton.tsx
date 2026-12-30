"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useEffect, useRef } from "react";
import { Power } from "lucide-react";
import { haltNow, stopNow } from "@/app/actions";
import { settingsHref } from "@/lib/settings-tabs";

// The kill switch in the header: its state on every page, and the way to turn
// it on. Turning it off needs the PIN, so that lives in Settings.

/** The header outlives page changes, so it asks again now and then: Dawn can turn the switch on by itself. */
const RECHECK_MS = 60_000;

export function KillSwitchButton({ on, halted, canSell, detail, exits }: { on: boolean; halted: boolean; canSell: boolean; detail: string | null; exits: string }) {
  const [state, action, pending] = useActionState(stopNow, null);
  const [haltState, haltAction, halting] = useActionState(haltNow, null);
  const router = useRouter();
  const note = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const recheck = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    const timer = setInterval(recheck, RECHECK_MS);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [router]);

  return (
    <>
      <button
        type="button"
        popoverTarget="kill-switch-note"
        aria-label={on ? "Kill switch: on, Dawn is stopped" : "Kill switch: off"}
        title="Kill switch"
        className={`inline-flex h-11 items-center justify-center gap-2 rounded-full border outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          on ? "border-loss bg-loss/15 px-4 text-sm font-medium text-loss hover:bg-loss/25" : "w-11 border-loss/50 text-loss hover:bg-loss/10"
        }`}
      >
        <Power aria-hidden="true" className="size-[18px]" strokeWidth={2} />
        {on && <span>Stopped</span>}
      </button>
      <div
        id="kill-switch-note"
        ref={note}
        popover="auto"
        className="inset-auto top-[72px] right-5 m-0 w-80 max-w-[calc(100vw-2.5rem)] rounded-[20px] border border-muted-foreground/15 bg-card p-[18px] text-sm text-foreground shadow-[0_16px_48px_rgba(0,0,0,0.4)] sm:right-[max(2rem,calc((100vw-1120px)/2+2rem))]"
      >
        <strong className="font-medium">{halted ? "Everything is halted" : on ? "Dawn is stopped" : "Stop Dawn?"}</strong>
        {on ? (
          <>
            <p className="mt-2 leading-relaxed text-muted-foreground">
              {detail} No agent run starts and nothing is bought until you turn it off. {exits}
            </p>
            <Link
              href={settingsHref("safety", "kill-switch")}
              onClick={() => note.current?.hidePopover()}
              className="mt-3 inline-flex h-10 items-center rounded-full border border-input px-4 font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
            >
              Turn it off in Settings
            </Link>
          </>
        ) : (
          <>
            <p className="mt-2 leading-relaxed text-muted-foreground">
              No agent run starts, and one already going saves no suggestions. Any buy still waiting to fill is cancelled. {exits} Prices, your portfolio and
              backups keep updating. Turning it off again needs your PIN.
            </p>
            <form action={action} className="mt-3">
              <button
                type="submit"
                disabled={pending}
                className="inline-flex h-10 items-center rounded-full border border-loss bg-loss/15 px-5 font-semibold text-loss outline-none hover:bg-loss/25 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                {pending ? "Stopping…" : "Stop now"}
              </button>
            </form>
          </>
        )}
        <p role="status" className={state && !state.ok ? "mt-3 text-loss" : "sr-only"}>{state?.message}</p>
        {canSell && !halted && (
          <details className="mt-4 border-t border-muted-foreground/15 pt-3">
            <summary className="cursor-pointer text-muted-foreground">Halt everything</summary>
            <p className="mt-2 leading-relaxed">
              This also stops selling at a stop, at a target or on day 20, and cancels a sale that&apos;s still open. A stop already held at the broker stays there and can still sell.{" "}
              <strong className="font-medium text-loss">Stocks without one aren&apos;t protected until you turn this off with your PIN.</strong>
            </p>
            <form action={haltAction} className="mt-3">
              <button
                type="submit"
                disabled={halting}
                className="inline-flex h-10 items-center rounded-full border border-loss/50 px-4 font-medium text-loss outline-none hover:bg-loss/10 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                {halting ? "Halting…" : "Halt everything"}
              </button>
            </form>
          </details>
        )}
        <p role="status" className={haltState && !haltState.ok ? "mt-3 text-loss" : "sr-only"}>{haltState?.message}</p>
      </div>
    </>
  );
}
