"use client";

import { useActionState, useState } from "react";
import { saveReserve } from "./actions";

// The cash reserve controls on Settings. The quick buttons only fill in the
// amount; nothing is saved until you press Save.

const PRESETS = [
  { label: "$20 · Pro", amount: "20" },
  { label: "$100 · Max", amount: "100" },
];

const field =
  "h-11 rounded-full border border-input bg-background px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function ReserveForm({ amount, dueDay, remindDays }: { amount: string; dueDay: number; remindDays: number }) {
  const [state, action, pending] = useActionState(saveReserve, null);
  const [value, setValue] = useState(amount);
  return (
    <form action={action} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <label htmlFor="reserve-amount" className="text-sm font-medium">
          Amount to keep in cash
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted-foreground">
              $
            </span>
            <input
              id="reserve-amount"
              name="amount"
              inputMode="decimal"
              required
              autoComplete="off"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className={`${field} w-36 pl-7`}
            />
          </div>
          {PRESETS.map((p) => (
            <button
              key={p.amount}
              type="button"
              onClick={() => setValue(p.amount)}
              aria-pressed={value === p.amount}
              className="h-11 rounded-full border border-input px-4 text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:font-medium"
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap gap-4">
        <div className="flex flex-col gap-2">
          <label htmlFor="reserve-due" className="text-sm font-medium">
            Billing day of the month
          </label>
          <input id="reserve-due" name="dueDay" type="number" min={1} max={31} required defaultValue={dueDay} className={`${field} w-28`} />
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor="reserve-remind" className="text-sm font-medium">
            Remind me this many days before
          </label>
          <input
            id="reserve-remind"
            name="remindDays"
            type="number"
            min={0}
            max={14}
            required
            defaultValue={remindDays}
            className={`${field} w-28`}
          />
        </div>
      </div>
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
        >
          {pending ? "Saving…" : "Save"}
        </button>
        <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>
          {state?.message}
        </p>
      </div>
    </form>
  );
}
