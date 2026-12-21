"use client";

import { useActionState } from "react";
import { savePin } from "./actions";

// Setting or changing the PIN. Changing it needs the current one, which counts
// toward the 15-minute lock like any other try. A forgotten PIN is cleared
// from a terminal on this computer: npm run pin:reset -- --yes.

const field =
  "h-10 w-40 rounded-full border border-input bg-background px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring";

function PinField({ id, name, label }: { id: string; name: string; label: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">{label}</label>
      <input id={id} name={name} type="password" inputMode="numeric" autoComplete="off" required minLength={6} maxLength={12} pattern="[0-9]{6,12}" className={field} />
    </div>
  );
}

export function PinForm({ pinSet }: { pinSet: boolean }) {
  const [state, action, pending] = useActionState(savePin, null);
  return (
    <form action={action} className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-4">
        {pinSet && <PinField id="pin-current" name="currentPin" label="Current PIN" />}
        <PinField id="pin-new" name="newPin" label={pinSet ? "New PIN" : "PIN"} />
        <PinField id="pin-confirm" name="confirmPin" label={pinSet ? "New PIN again" : "PIN again"} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
        >
          {pending ? "Saving…" : pinSet ? "Change PIN" : "Set PIN"}
        </button>
        <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>{state?.message}</p>
      </div>
    </form>
  );
}
