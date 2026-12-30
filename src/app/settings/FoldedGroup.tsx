"use client";

import { ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";

// One line per group on the long parts of Settings; clicking it shows what's in
// it. The fields stay in the form while it's closed, so saving sends them all
// and what you typed is kept. A closed group says so when it has something
// unsaved, waiting or wrong.

export function FoldedGroup({ title, detail, list, attention, marks, children }: {
  title: string;
  detail: ReactNode;
  /** What's inside, for groups whose name doesn't say. */
  list?: string;
  /** Something in it needs you, so it opens by itself. You can still close it. */
  attention: boolean;
  marks: { text: string; bad?: boolean }[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(attention);
  const [seen, setSeen] = useState(attention);
  if (seen !== attention) {
    setSeen(attention);
    if (attention) setOpen(true);
  }
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="group rounded-2xl border border-muted-foreground/10">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl px-4 py-3 text-sm outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" />
        <span className="font-medium">{title}</span>{" "}
        <span className="text-xs text-muted-foreground">{detail}</span>
        {marks.map((m) => (
          <span key={m.text} className={`rounded-full px-2.5 py-0.5 text-xs ${m.bad ? "bg-loss/12 text-loss" : "bg-accent"}`}>{m.text}</span>
        ))}
        {list && <span className="w-full pl-7 text-xs leading-relaxed text-muted-foreground group-open:hidden">{list}</span>}
      </summary>
      <div className="px-2 pt-1 pb-2">{children}</div>
    </details>
  );
}
