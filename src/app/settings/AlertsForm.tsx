"use client";

import { useActionState } from "react";
import { saveAlerts, sendTestAlert, type ActionState } from "./actions";

export interface AlertRow {
  kind: string;
  label: string;
  when: string;
  on: boolean;
  /** Always on: it can't be turned off. */
  fixed: boolean;
}

export function AlertsForm({ rows }: { rows: AlertRow[] }) {
  const [saved, save, saving] = useActionState(saveAlerts, null);
  const [tested, test, testing] = useActionState(sendTestAlert, null);
  return (
    <div className="flex flex-col gap-4">
      <form action={save} className="flex flex-col gap-3">
        <input type="hidden" name="form" value="alerts" />
        {rows.map((r) => (
          <label key={r.kind} className="flex items-start gap-3 text-sm">
            <input
              key={String(r.on)} type="checkbox" name={r.fixed ? undefined : r.kind} defaultChecked={r.on} disabled={r.fixed}
              className="mt-0.5 size-4 shrink-0 accent-primary"
            />
            <span className="flex flex-col">
              <span className="font-medium">{r.label}{r.fixed && <span className="font-normal text-muted-foreground"> (always on)</span>}</span>
              <span className="text-muted-foreground">{r.when}</span>
            </span>
          </label>
        ))}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit" disabled={saving}
            className="inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
          >
            {saving ? "Saving…" : "Save"}
          </button>
          <Status state={saved} />
        </div>
      </form>
      <form action={test} className="flex flex-wrap items-center gap-3">
        <button
          type="submit" disabled={testing}
          className="inline-flex h-11 items-center rounded-full border border-input bg-background px-5 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          {testing ? "Sending…" : "Send a test alert"}
        </button>
        <Status state={tested} />
      </form>
    </div>
  );
}

function Status({ state }: { state: ActionState }) {
  return <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>{state?.message}</p>;
}
