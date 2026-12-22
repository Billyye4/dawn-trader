"use client";

import { useActionState } from "react";
import { savePretendAmount } from "./actions";

// The pretend amount per pick. A display choice kept in this browser, so it
// needs no PIN and touches no stored data.

export function PretendForm({ amount }: { amount: string }) {
  const [state, action, pending] = useActionState(savePretendAmount, null);
  return (
    <form action={action} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <label htmlFor="pretend-amount" className="text-sm font-medium">
          Pretend amount per pick
        </label>
        <div className="relative w-36">
          <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted-foreground">
            $
          </span>
          <input
            key={amount}
            id="pretend-amount"
            name="amount"
            inputMode="decimal"
            required
            autoComplete="off"
            defaultValue={amount}
            className="h-11 w-36 rounded-full border border-input bg-background px-4 pl-7 outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
