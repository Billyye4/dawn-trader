"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { NAV, isCurrent } from "./nav";

// The floating dock (docs/DESIGN.md, "Layout"). It slides away a moment after
// the pointer leaves, and comes back when the pointer reaches the bottom edge
// or keyboard focus moves into it. On touch screens, which have no hover, it
// stays put.

const HIDE_AFTER_LOAD_MS = 2500;
const HIDE_AFTER_LEAVE_MS = 1200;

type Ref<T> = { current: T };

/** Hides the dock after `ms`, unless the pointer or focus is in it by then. Never on touch screens. */
function scheduleHide(
  timer: Ref<ReturnType<typeof setTimeout> | undefined>,
  hovering: Ref<boolean>,
  focused: Ref<boolean>,
  setShown: (shown: boolean) => void,
  ms: number,
) {
  clearTimeout(timer.current);
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
  timer.current = setTimeout(() => {
    if (!hovering.current && !focused.current) setShown(false);
  }, ms);
}

/** `inboxDot` is a small server-rendered mark, shown while something waits for an answer. */
export function Dock({ inboxDot }: { inboxDot?: ReactNode }) {
  const pathname = usePathname();
  const [shown, setShown] = useState(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const hovering = useRef(false);
  const focused = useRef(false);

  const show = () => {
    clearTimeout(timer.current);
    setShown(true);
  };
  const hideSoon = (ms: number) => scheduleHide(timer, hovering, focused, setShown, ms);

  useEffect(() => {
    const pending = timer;
    scheduleHide(pending, hovering, focused, setShown, HIDE_AFTER_LOAD_MS);
    return () => clearTimeout(pending.current);
  }, []);

  return (
    <>
      {/* Pointer catcher along the bottom edge, and the handle shown while hidden. */}
      <div
        aria-hidden="true"
        onMouseEnter={show}
        className="fixed inset-x-0 bottom-0 z-40 h-7"
      />
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed bottom-2.5 left-1/2 z-40 h-[5px] w-11 -translate-x-1/2 rounded-full bg-muted-foreground/35 transition-opacity duration-200 ${
          shown ? "opacity-0" : "opacity-100"
        }`}
      />
      <nav
        aria-label="Main"
        onMouseEnter={() => {
          hovering.current = true;
          show();
        }}
        onMouseLeave={() => {
          hovering.current = false;
          hideSoon(HIDE_AFTER_LEAVE_MS);
        }}
        onFocus={() => {
          focused.current = true;
          show();
        }}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) {
            focused.current = false;
            hideSoon(HIDE_AFTER_LEAVE_MS);
          }
        }}
        className={`fixed bottom-5 left-1/2 z-41 flex max-w-[calc(100vw-1.5rem)] gap-1 overflow-x-auto rounded-full border border-muted-foreground/15 bg-card/80 p-1.5 shadow-[0_12px_40px_rgba(0,0,0,0.35)] backdrop-blur-lg transition-[translate,opacity] duration-300 ease-out motion-reduce:transition-none ${
          shown ? "-translate-x-1/2 translate-y-0 opacity-100" : "-translate-x-1/2 translate-y-[140%] opacity-0"
        }`}
      >
        {NAV.map(({ href, label, icon: Icon }) => {
          const current = isCurrent(href, pathname);
          return (
            <Link
              key={href}
              href={href}
              title={label}
              aria-current={current ? "page" : undefined}
              className={`inline-flex h-11 shrink-0 items-center gap-2 rounded-full font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                current ? "bg-accent px-4 text-foreground" : "px-3 text-foreground/80 hover:bg-accent/60"
              }`}
            >
              <span className="relative inline-flex">
                <Icon aria-hidden="true" className={`size-5 ${current ? "text-glow" : ""}`} strokeWidth={1.8} />
                {href === "/inbox" && inboxDot}
              </span>
              <span className={current ? "" : "sr-only"}>{label}</span>
            </Link>
          );
        })}
      </nav>
    </>
  );
}
