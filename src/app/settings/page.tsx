import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { Panel } from "@/components/screen";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { db } from "@/lib/db";
import { getReserve } from "@/lib/reserve";
import { ReserveForm } from "./ReserveForm";

export const metadata: Metadata = { title: "Settings · Dawn" };

const LATER = [
  { name: "Auto-trading", phase: "phase 5", what: "Off by default, with its own limits and track-record requirement." },
  { name: "Trading hours", phase: "phase 5", what: "Which sessions new entries may use. Exits run in every session." },
  { name: "Risk limits", phase: "phase 5", what: "Each limit with its value and its use over the last 24 hours." },
  { name: "Notifications", phase: "phase 5", what: "Which events notify you." },
];

export default function SettingsPage() {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-[40px] leading-none font-light tracking-tight">Settings</h1>
      <Panel title="Appearance" labelledBy="appearance">
        <p className="text-sm text-muted-foreground">
          Saved in this browser and applied before the page paints.
        </p>
        <ThemeSwitcher />
      </Panel>
      <Panel title="Cash reserve" labelledBy="reserve">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Cash kept back for your Claude subscription. Today shows it and reminds you before the billing day to
          withdraw it in the Robinhood app; Dawn never moves money. From phase 5, orders can never spend it.
        </p>
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <Reserve />
        </Suspense>
      </Panel>
      <Panel title="Backups" labelledBy="backups">
        <p className="text-sm leading-relaxed text-muted-foreground">
          The worker backs up the database each night and checks once a week that a backup restores. Today&apos;s
          health panel shows when each last ran. To back up or check by hand, run <code>npm run backup</code>.
        </p>
      </Panel>
      <Panel title="Coming later" labelledBy="later">
        <ul className="flex flex-col gap-3 text-sm">
          {LATER.map((s) => (
            <li key={s.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <strong className="font-medium">{s.name}</strong>
              <span className="text-muted-foreground">{s.what}</span>
              <span className="ml-auto rounded-full bg-accent px-2.5 py-0.5 text-xs">{s.phase}</span>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}

async function Reserve() {
  // Read the database on every request, not once at build time.
  await connection();
  const r = await getReserve(db);
  const amount = r.amountCents % 100 === 0 ? String(r.amountCents / 100) : (r.amountCents / 100).toFixed(2);
  return <ReserveForm amount={amount} dueDay={r.dueDay} remindDays={r.remindDays} />;
}
