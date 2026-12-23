"use client";

import { useActionState } from "react";
import { answerNotSent } from "./actions";

/** For an order Dawn sent without a clear answer and can't find: only you can check the Robinhood app. */
export function NotSentForm({ id, sale }: { id: number; sale: boolean }) {
  const [state, action, pending] = useActionState(answerNotSent, null);
  return (
    <form action={action} className="flex flex-col gap-3 rounded-2xl border border-loss/40 bg-loss/10 p-4">
      <p>
        Look for this order in the Robinhood app. If it&apos;s there, cancel it there and leave this open: Dawn keeps
        looking for it. If it isn&apos;t, say so here.{sale && " Until this is settled, Dawn can't sell this stock at its stop or target."}
      </p>
      <input type="hidden" name="id" value={id} />
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`not-sent-${id}`} className="font-medium">PIN</label>
          <input
            id={`not-sent-${id}`} name="pin" type="password" inputMode="numeric" autoComplete="off" required minLength={6} maxLength={12} pattern="[0-9]{6,12}"
            className="h-10 w-40 rounded-full border border-input bg-background px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
        <button
          type="submit" disabled={pending}
          className="inline-flex h-10 items-center rounded-full border border-input bg-background px-5 font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          {pending ? "Checking…" : "It isn't in Robinhood"}
        </button>
      </div>
      <p role="status" className={state && !state.ok ? "text-loss" : "text-muted-foreground"}>{state?.message}</p>
    </form>
  );
}
