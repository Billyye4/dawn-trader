"use client";

import { useActionState } from "react";
import { Plus, X } from "lucide-react";
import { addSymbols, removeSymbol, type WatchlistState } from "./actions";

// The add and remove controls on Markets. Each shows the action's answer in a
// live region, so screen readers hear it too.

function Message({ state }: { state: WatchlistState }) {
  return (
    <p role="status" className={`min-h-5 text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>
      {state?.message}
    </p>
  );
}

export function AddSymbolForm() {
  const [state, action, pending] = useActionState(addSymbols, null);
  return (
    <form action={action} className="flex flex-col gap-1.5">
      <div className="flex gap-2">
        <label htmlFor="add-symbols" className="sr-only">
          Symbols to add
        </label>
        <input
          id="add-symbols"
          name="symbols"
          required
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          placeholder="Add symbols, like SPY QQQ"
          className="h-11 min-w-0 flex-1 rounded-full border border-input bg-background px-4 uppercase outline-none placeholder:normal-case placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
        />
        <button
          type="submit"
          disabled={pending}
          className="inline-flex h-11 items-center gap-1.5 rounded-full bg-primary px-5 font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
        >
          <Plus aria-hidden="true" className="size-4" strokeWidth={2.5} />
          {pending ? "Adding…" : "Add"}
        </button>
      </div>
      <Message state={state} />
    </form>
  );
}

export function RemoveSymbolButton({ symbol }: { symbol: string }) {
  const [state, action, pending] = useActionState(removeSymbol, null);
  return (
    <form action={action} className="flex items-center gap-2">
      <input type="hidden" name="symbol" value={symbol} />
      {state && !state.ok && (
        <span role="status" className="text-sm text-loss">
          {state.message}
        </span>
      )}
      <button
        type="submit"
        disabled={pending}
        aria-label={`Remove ${symbol} from the watchlist`}
        title="Remove from watchlist"
        className="grid size-9 place-items-center rounded-full text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        <X aria-hidden="true" className="size-4" />
      </button>
    </form>
  );
}
