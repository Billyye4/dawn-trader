"use server";

import { refresh } from "next/cache";
import { db } from "@/lib/db";
import { reserveInput, setReserve } from "@/lib/reserve";
import { assertSession, SessionError } from "@/lib/security/action-guard";

// Changes to the cash reserve from Settings. Like every Server Action, it
// checks the session and validates its own input before touching the database.
//
// Until phase 5 nothing can trade, so raising and lowering both apply at once.
// From phase 5, lowering the reserve frees cash for orders, so it will follow
// the risk-limit rule: PIN, effective at the next session (ARCHITECTURE.md).

export type ReserveState = { ok: boolean; message: string } | null;

export async function saveReserve(_prev: ReserveState, formData: FormData): Promise<ReserveState> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  const parsed = reserveInput.safeParse({
    amount: formData.get("amount"),
    dueDay: formData.get("dueDay"),
    remindDays: formData.get("remindDays"),
  });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0].message };

  const { amount, dueDay, remindDays } = parsed.data;
  const changed = await setReserve(db, { amountCents: amount, dueDay, remindDays });
  if (!changed) return { ok: true, message: "No change." };
  refresh();
  const dollars = (amount / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  return { ok: true, message: `Saved: ${dollars} reserved, due on day ${dueDay} of each month.` };
}
