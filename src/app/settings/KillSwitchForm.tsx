"use client";

import { useActionState } from "react";
import { turnKillSwitchOff } from "./actions";

/** Turning the kill switch off: the riskier direction, so it needs the PIN. */
export function KillSwitchForm({ pinSet }: { pinSet: boolean }) {
  const [state, action, pending] = useActionState(turnKillSwitchOff, null);
  if (!pinSet) return <p className="text-sm">Turning it off needs a PIN. Set one in the PIN section below first.</p>;
  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="kill-switch-pin" className="text-sm font-medium">PIN</label>
        <input
          id="kill-switch-pin" name="pin" type="password" inputMode="numeric" autoComplete="off" required minLength={6} maxLength={12} pattern="[0-9]{6,12}"
          className="h-10 w-40 rounded-full border border-input bg-background px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
      <button
        type="submit"
        disabled={pending}
        className="inline-flex h-10 items-center rounded-full border border-input bg-background px-5 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
      >
        {pending ? "Checking…" : "Turn it off"}
      </button>
      <p role="status" className={`w-full text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>{state?.message}</p>
    </form>
  );
}
