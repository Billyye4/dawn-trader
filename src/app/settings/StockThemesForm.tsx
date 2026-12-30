"use client";

import Link from "next/link";
import { startTransition, useActionState, useState } from "react";
import { Dropdown } from "@/components/Dropdown";
import { settingsHref } from "@/lib/settings-tabs";
import { cancelPendingTheme, saveStockThemes } from "./actions";
import { FoldedGroup } from "./FoldedGroup";

// Each watched or held stock's theme on Settings. A stock's first theme applies
// at once; moving one to another theme needs the PIN and waits for the next
// regular-session open. As with the limits, the page works out which is which
// only to show the PIN field: the server decides again for itself.
//
// The form is sent from onSubmit, not with `action`: React resets such a form
// after every send, which puts the menus back to other themes than the ones
// chosen, so the next save would move the wrong stock.

export interface ThemedStock {
  symbol: string;
  /** The theme in force, or "" when it has none. */
  theme: string;
  pending: { id: number; text: string } | null;
}

export interface ThemeGroup {
  id: string;
  name: string;
  /** Its share of the account, like "47% of the account". */
  share: string;
  over: boolean;
  stocks: ThemedStock[];
}

const smallButton =
  "inline-flex h-8 items-center rounded-full border border-input px-3 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring";

export function StockThemesForm({ groups, options, pinSet, pinLocked }: { groups: ThemeGroup[]; options: { id: string; name: string }[]; pinSet: boolean; pinLocked: string | null }) {
  const [state, action, saving] = useActionState(saveStockThemes, null);
  const [cancelState, cancelAction] = useActionState(cancelPendingTheme, null);
  const stocks = groups.flatMap((g) => g.stocks);
  const inForce = () => Object.fromEntries(stocks.map((s) => [s.symbol, s.theme]));
  const [chosen, setChosen] = useState<Record<string, string>>(inForce);
  // After a save or a cancel the page sends the themes again; show those.
  const signature = stocks.map((s) => `${s.symbol}:${s.theme}:${s.pending?.id ?? ""}`).join("|");
  const [seen, setSeen] = useState(signature);
  const [pin, setPin] = useState("");
  if (seen !== signature) {
    setSeen(signature);
    setChosen(inForce());
  }
  const moved = stocks.filter((s) => s.theme !== "" && (chosen[s.symbol] ?? s.theme) !== s.theme).map((s) => s.symbol);

  return (
    <>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          setPin("");
          startTransition(() => action(data));
        }}
        className="flex flex-col gap-6"
      >
        <div className="flex flex-col gap-2">
          {groups.map((group) => {
            const waiting = group.stocks.filter((s) => s.pending).length;
            const unsaved = group.stocks.some((s) => (chosen[s.symbol] ?? s.theme) !== s.theme);
            return (
              <FoldedGroup
                key={group.id}
                title={group.name}
                detail={<><span className={group.over ? "text-loss" : undefined}>{group.share}</span> · {group.stocks.length === 1 ? "1 stock" : `${group.stocks.length} stocks`}</>}
                list={group.stocks.map((s) => s.symbol).join(", ")}
                attention={group.over || waiting > 0}
                marks={[...(waiting > 0 ? [{ text: `${waiting} pending` }] : []), ...(unsaved ? [{ text: "Not saved yet" }] : [])]}
              >
                <div className="grid gap-2 sm:grid-cols-2">
                  {group.stocks.map((s) => (
                    <div key={s.symbol} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-background/60 px-4 py-2">
                      <label htmlFor={`theme-${s.symbol}`} className="min-w-16 flex-1 text-sm font-medium">{s.symbol}</label>
                      <Dropdown
                        id={`theme-${s.symbol}`}
                        name={`theme:${s.symbol}`}
                        value={chosen[s.symbol] ?? s.theme}
                        onChange={(e) => setChosen((c) => ({ ...c, [s.symbol]: e.target.value }))}
                        aria-describedby={s.pending ? `theme-${s.symbol}-pending` : undefined}
                        className="h-10 w-52 text-sm"
                      >
                        {s.theme === "" && <option value="">Choose a theme</option>}
                        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                      </Dropdown>
                      {s.pending && (
                        <span className="flex w-full flex-wrap items-center gap-2 text-xs">
                          <span id={`theme-${s.symbol}-pending`} className="rounded-full bg-accent px-2.5 py-0.5">Pending: {s.pending.text}</span>
                          {/* Belongs to its own small form below: forms can't nest. */}
                          <button type="submit" form={`cancel-theme-${s.pending.id}`} aria-label={`Cancel the pending theme change for ${s.symbol}`} className={smallButton}>Cancel</button>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              </FoldedGroup>
            );
          })}
        </div>

        {moved.length > 0 && (
          <div className="flex flex-col gap-2 rounded-2xl border border-muted-foreground/15 px-4 py-3">
            <p className="text-sm">
              Moving {moved.join(", ")} can make room for a buy the limit would refuse. It takes effect at the next regular-session open and needs your PIN.
            </p>
            {pinSet ? (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="themes-pin" className="text-sm font-medium">PIN</label>
                <input
                  id="themes-pin" name="pin" type="password" inputMode="numeric" autoComplete="off" maxLength={12}
                  value={pin} onChange={(e) => setPin(e.target.value)}
                  className="h-10 w-40 rounded-full border border-input bg-background px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                {pinLocked && <p className="text-sm text-loss">{pinLocked}</p>}
              </div>
            ) : (
              <p className="text-sm text-loss"><Link className="underline" href={settingsHref("safety", "pin")}>Set a PIN in Safety</Link> before moving a stock. A stock&apos;s first theme needs no PIN.</p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={saving}
            className="inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
          >
            {saving ? "Saving…" : "Save themes"}
          </button>
          <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>{state?.message}</p>
          {cancelState && <p role="status" className={`text-sm ${!cancelState.ok ? "text-loss" : "text-muted-foreground"}`}>{cancelState.message}</p>}
        </div>
      </form>
      {stocks.filter((s) => s.pending).map((s) => (
        <form key={s.pending!.id} id={`cancel-theme-${s.pending!.id}`} action={cancelAction} hidden>
          <input type="hidden" name="id" value={s.pending!.id} />
        </form>
      ))}
    </>
  );
}
