"use client";

import { useActionState, useRef } from "react";
import { approvePick, practisePick, rejectPick, withdrawPick, type AnswerState } from "./actions";

// The buttons that answer a suggestion. Approving opens a dialog that repeats
// the exact order and asks for the PIN; everything safer is one click.

const ring = "outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60";
const primary = `inline-flex h-11 items-center rounded-full bg-primary px-5 font-semibold text-primary-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background ${ring}`;
const secondary = `inline-flex h-11 items-center rounded-full border border-input bg-background px-5 text-sm font-medium hover:bg-accent ${ring}`;

function Status({ state }: { state: AnswerState }) {
  return <p role="status" className={`text-sm ${state && !state.ok ? "text-loss" : "text-muted-foreground"}`}>{state?.message}</p>;
}

export interface OrderText {
  headline: string;
  lines: string[];
}

export function ApproveForm({ id, quantity, limitCents, order, pinSet, canSend }: { id: number; quantity: number; limitCents: number; order: OrderText; pinSet: boolean; canSend: boolean }) {
  const [state, action, pending] = useActionState(approvePick, null);
  const dialog = useRef<HTMLDialogElement>(null);
  if (!pinSet) return <p className="text-sm">Approving needs a PIN. Set one in Settings &gt; Risk limits first.</p>;
  return (
    <>
      <button type="button" className={`self-start ${primary}`} onClick={() => dialog.current?.showModal()}>Approve…</button>
      <dialog
        ref={dialog}
        aria-labelledby={`approve-${id}`}
        className="m-auto w-96 max-w-[calc(100vw-2rem)] rounded-[22px] border border-muted-foreground/15 bg-card p-6 text-foreground backdrop:bg-black/50"
      >
        <form action={action} className="flex flex-col gap-4">
          <h2 id={`approve-${id}`} className="text-lg font-medium">{order.headline}</h2>
          <ul className="flex flex-col gap-1 text-sm text-muted-foreground">{order.lines.map((l) => <li key={l}>{l}</li>)}</ul>
          <p className="text-sm">{canSend
            ? "This is the demo: Dawn checks everything again, then sends the order to a pretend broker."
            : "Dawn can't place orders yet, so nothing is sent."}</p>
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="quantity" value={quantity} />
          <input type="hidden" name="limitCents" value={limitCents} />
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`pin-${id}`} className="text-sm font-medium">PIN</label>
            <input
              id={`pin-${id}`} name="pin" type="password" inputMode="numeric" autoComplete="off" required minLength={6} maxLength={12} pattern="[0-9]{6,12}"
              className={`h-10 w-40 rounded-full border border-input bg-background px-4 ${ring}`}
            />
          </div>
          <div className="flex flex-wrap gap-3">
            <button type="submit" disabled={pending} className={primary}>{pending ? "Checking…" : "Approve this order"}</button>
            <button type="button" className={secondary} onClick={() => dialog.current?.close()}>Cancel</button>
          </div>
          <Status state={state} />
        </form>
      </dialog>
    </>
  );
}

export function RejectForm({ id }: { id: number }) {
  const [state, action, pending] = useActionState(rejectPick, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="id" value={id} />
      <label htmlFor={`note-${id}`} className="sr-only">Note (optional)</label>
      <input id={`note-${id}`} name="note" maxLength={500} placeholder="Note (optional)" className={`h-10 w-56 rounded-full border border-input bg-background px-4 text-sm ${ring}`} />
      <button type="submit" disabled={pending} className={secondary}>{pending ? "Saving…" : "Reject"}</button>
      <Status state={state} />
    </form>
  );
}

/** `ordered`: its order is already with the broker, so withdrawing cancels the rest. */
export function WithdrawForm({ id, ordered = false }: { id: number; ordered?: boolean }) {
  const [state, action, pending] = useActionState(withdrawPick, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="id" value={id} />
      <button type="submit" disabled={pending} className={secondary}>{pending ? "Withdrawing…" : ordered ? "Cancel what hasn't filled" : "Withdraw"}</button>
      <Status state={state} />
    </form>
  );
}

export function PracticeForm({ id }: { id: number }) {
  const [state, action, pending] = useActionState(practisePick, null);
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="id" value={id} />
      <span className="text-sm font-medium">Practice: would you buy this?</span>
      <button type="submit" name="answer" value="yes" disabled={pending} className={secondary}>Yes</button>
      <button type="submit" name="answer" value="no" disabled={pending} className={secondary}>No</button>
      <Status state={state} />
    </form>
  );
}
