"use client";

import { startTransition, useActionState, useState } from "react";
import { Dropdown } from "@/components/Dropdown";
import { NOTE_MAX, REASONS, SALE_REASONS } from "@/lib/picks/policy";
import { savePick, saveSale, undoPick, type PickState } from "./actions";

// Logging a pick, its sale, or a mistake. Each shows the action's answer in a
// live region, so screen readers hear it too.

const ring = "outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60";
const primary = `inline-flex h-11 items-center self-start rounded-full bg-primary px-5 font-semibold text-primary-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background ${ring}`;
const secondary = `inline-flex h-10 items-center rounded-full border border-input bg-background px-4 text-sm font-medium hover:bg-accent ${ring}`;
const field = `h-11 rounded-full border border-input bg-background px-4 ${ring}`;

function Status({ state }: { state: PickState }) {
  return <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>{state?.message}</p>;
}

const EMPTY = { symbol: "", reason: "", note: "", bought: false };

export function LogPickForm() {
  // A refused pick keeps what you typed. That's also why the form uses onSubmit:
  // React resets a form after its `action`, which empties menus and checkboxes even when their values are kept here.
  const [values, setValues] = useState(EMPTY);
  const [state, action, pending] = useActionState(async (prev: PickState, form: FormData) => {
    const result = await savePick(prev, form);
    if (result?.ok) setValues(EMPTY);
    return result;
  }, null);
  return (
    <form onSubmit={(e) => { e.preventDefault(); const form = new FormData(e.currentTarget); startTransition(() => action(form)); }} className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="pick-symbol" className="text-sm font-medium">Symbol</label>
          <input
            id="pick-symbol" name="symbol" required maxLength={12} autoComplete="off" spellCheck={false} placeholder="AAPL"
            value={values.symbol} onChange={(e) => setValues({ ...values, symbol: e.target.value })}
            className={`w-36 uppercase placeholder:text-muted-foreground ${field}`}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="pick-reason" className="text-sm font-medium">Why this one?</label>
          <Dropdown id="pick-reason" name="reason" required value={values.reason} onChange={(e) => setValues({ ...values, reason: e.target.value })}>
            <option value="" disabled>Choose a reason</option>
            {Object.entries(REASONS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Dropdown>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="pick-note" className="text-sm font-medium">What did you see, and what could go wrong?</label>
        <textarea
          id="pick-note" name="note" required maxLength={NOTE_MAX} rows={3} aria-describedby="pick-note-help"
          value={values.note} onChange={(e) => setValues({ ...values, note: e.target.value })}
          className={`rounded-2xl border border-input bg-background px-4 py-3 text-sm ${ring}`}
        />
        <p id="pick-note-help" className="text-xs text-muted-foreground">Leave out dollar amounts and share counts. The note stays on this PC, and the agent never sees it.</p>
      </div>
      <label className="flex min-h-11 items-center gap-3 text-sm">
        <input type="checkbox" name="bought" checked={values.bought} onChange={(e) => setValues({ ...values, bought: e.target.checked })} className={`size-5 accent-primary ${ring}`} />
        I really bought it (leave this off for an idea)
      </label>
      <button type="submit" disabled={pending} className={primary}>{pending ? "Saving…" : "Save this pick"}</button>
      <Status state={state} />
    </form>
  );
}

export function SaleForm({ id, symbol }: { id: number; symbol: string }) {
  const [state, action, pending] = useActionState(saveSale, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="id" value={id} />
      <label htmlFor={`sale-${id}`} className="sr-only">Why you sold {symbol}</label>
      <Dropdown id={`sale-${id}`} name="reason" required defaultValue="" className="h-10 text-sm">
        <option value="" disabled>Why did you sell?</option>
        {Object.entries(SALE_REASONS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Dropdown>
      <button type="submit" disabled={pending} aria-label={`Mark ${symbol} as sold`} className={secondary}>{pending ? "Saving…" : "Mark as sold"}</button>
      <Status state={state} />
    </form>
  );
}

export function UndoForm({ id, symbol }: { id: number; symbol: string }) {
  const [state, action, pending] = useActionState(undoPick, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="id" value={id} />
      <button type="submit" disabled={pending} aria-label={`Withdraw ${symbol}, logged by mistake`} className={secondary}>{pending ? "Withdrawing…" : "Logged by mistake"}</button>
      <Status state={state} />
    </form>
  );
}
