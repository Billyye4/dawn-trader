"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { fromDisplay, isRiskier, LIMIT_GROUPS, type LimitGroup, type LimitKey } from "@/lib/checklist/limit-edits";
import { settingsHref } from "@/lib/settings-tabs";
import { cancelPendingLimit, saveLimits } from "./actions";
import { FoldedGroup } from "./FoldedGroup";

// The risk limits on Settings. Every value is shown in the units you'd say it
// in (dollars, percent, days). Lowering risk applies at once; raising it needs
// the PIN and waits for the next regular-session open. The page works out
// which changes are riskier only to show the PIN field: the server decides
// again for itself, and a riskier change without the right PIN saves nothing.

export interface LimitRow {
  key: LimitKey;
  label: string;
  help: string;
  group: LimitGroup;
  /** The value in force, in stored units, and as typed on the page. */
  current: number;
  shown: string;
  /** A prefix or suffix for the input: "$", "%", "×", "days". */
  prefix?: string;
  suffix?: string;
  defaultShown: string;
  defaultText: string;
  pending: { id: number; text: string } | null;
  note: string | null;
}

const field =
  "h-10 w-28 rounded-full border border-input bg-background px-4 text-right outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-loss";
const smallButton =
  "inline-flex h-8 items-center rounded-full border border-input px-3 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring";

export function LimitsForm({ rows, pinSet, pinLocked }: { rows: LimitRow[]; pinSet: boolean; pinLocked: string | null }) {
  const [state, action, pending] = useActionState(saveLimits, null);
  const [cancelState, cancelAction] = useActionState(cancelPendingLimit, null);
  const shownValues = () => Object.fromEntries(rows.map((r) => [r.key, r.shown]));
  const [values, setValues] = useState<Record<string, string>>(shownValues);
  // After a save or a cancel the page sends new values; show those, so a
  // pending raise doesn't stay in its field as if it were unsaved.
  const signature = rows.map((r) => `${r.key}:${r.shown}:${r.pending?.id ?? ""}`).join("|");
  const [seen, setSeen] = useState(signature);
  if (seen !== signature) {
    setSeen(signature);
    setValues(shownValues());
  }
  const riskier = rows.filter((r) => {
    const v = fromDisplay(r.key, values[r.key] ?? "");
    return v !== null && isRiskier(r.key, r.current, v);
  });

  return (
    <>
    <form action={action} className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        {LIMIT_GROUPS.map((group) => {
          const inGroup = rows.filter((r) => r.group === group);
          const wrong = inGroup.some((r) => fromDisplay(r.key, values[r.key] ?? "") === null);
          const unsaved = inGroup.some((r) => values[r.key] !== r.shown);
          const waiting = inGroup.filter((r) => r.pending).length;
          return (
            <FoldedGroup
              key={group}
              title={group}
              detail={inGroup.length === 1 ? "1 limit" : `${inGroup.length} limits`}
              attention={waiting > 0}
              marks={[
                ...(waiting > 0 ? [{ text: `${waiting} pending` }] : []),
                ...(wrong ? [{ text: "Check a value", bad: true }] : unsaved ? [{ text: "Not saved yet" }] : []),
              ]}
            >
              <div className="flex flex-col gap-3">
                {inGroup.map((r) => {
                  const invalid = fromDisplay(r.key, values[r.key] ?? "") === null;
                  return (
                    <div key={r.key} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl bg-background/60 px-4 py-3">
                      <div className="flex min-w-56 flex-1 flex-col gap-0.5">
                        <label htmlFor={`limit-${r.key}`} className="text-sm font-medium">{r.label}</label>
                        <span id={`limit-${r.key}-help`} className="text-xs leading-relaxed text-muted-foreground">
                          {r.help} Default {r.defaultText}.{r.note && <> {r.note}</>}
                        </span>
                        {r.pending && (
                          <span className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="rounded-full bg-accent px-2.5 py-0.5">Pending: {r.pending.text}</span>
                            {/* Belongs to its own small form below: forms can't nest. */}
                            <button type="submit" form={`cancel-${r.pending.id}`} aria-label={`Cancel the pending change to ${r.label}`} className={smallButton}>
                              Cancel
                            </button>
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        {r.prefix && <span aria-hidden="true" className="text-sm text-muted-foreground">{r.prefix}</span>}
                        <input
                          id={`limit-${r.key}`}
                          name={r.key}
                          inputMode="decimal"
                          autoComplete="off"
                          aria-describedby={`limit-${r.key}-help`}
                          aria-invalid={invalid || undefined}
                          value={values[r.key] ?? ""}
                          onChange={(e) => setValues((v) => ({ ...v, [r.key]: e.target.value }))}
                          className={field}
                        />
                        {r.suffix && <span aria-hidden="true" className="w-14 text-sm text-muted-foreground">{r.suffix}</span>}
                        <button
                          type="button"
                          onClick={() => setValues((v) => ({ ...v, [r.key]: r.defaultShown }))}
                          disabled={values[r.key] === r.defaultShown}
                          aria-label={`Reset ${r.label} to its default`}
                          className={`${smallButton} disabled:opacity-40`}
                        >
                          Default
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </FoldedGroup>
          );
        })}
      </div>

      {riskier.length > 0 && (
        <div className="flex flex-col gap-2 rounded-2xl border border-muted-foreground/15 px-4 py-3">
          <p className="text-sm">
            Riskier: {riskier.map((r) => r.label).join(", ")}.{" "}
            {riskier.length === 1 ? "It takes effect at the next regular-session open and needs" : "They take effect at the next regular-session open and need"} your PIN.
          </p>
          {pinSet ? (
            <div className="flex flex-col gap-1.5">
              <label htmlFor="limits-pin" className="text-sm font-medium">PIN</label>
              <input id="limits-pin" name="pin" type="password" inputMode="numeric" autoComplete="off" maxLength={12} className={`${field} w-40 text-left`} />
              {pinLocked && <p className="text-sm text-loss">{pinLocked}</p>}
            </div>
          ) : (
            <p className="text-sm text-loss"><Link className="underline" href={settingsHref("safety", "pin")}>Set a PIN in Safety</Link> before raising a limit. Lowering one needs no PIN.</p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-60"
        >
          {pending ? "Saving…" : "Save limits"}
        </button>
        <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>
          {state?.message}
        </p>
        {cancelState && (
          <p role="status" className={`text-sm ${!cancelState.ok ? "text-loss" : "text-muted-foreground"}`}>{cancelState.message}</p>
        )}
      </div>
    </form>
    {rows.filter((r) => r.pending).map((r) => (
      <form key={r.pending!.id} id={`cancel-${r.pending!.id}`} action={cancelAction} hidden>
        <input type="hidden" name="id" value={r.pending!.id} />
      </form>
    ))}
    </>
  );
}
