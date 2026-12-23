"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { logPick, sellPick, withdrawMyPick, type Saved } from "@/lib/picks/store";
import { assertSession, SessionError } from "@/lib/security/action-guard";

// Your own picks. Like every Server Action, each checks the session and
// validates its own input. No PIN: nothing is bought or sold.

export type PickState = Saved | null;

const RELOAD = "Something was missing. Reload the page and try again.";
const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
// The store gives the real answers about length and choices; these only bound what reaches it.
const pickInput = z.object({ symbol: z.string().max(40), reason: z.string().max(40), note: z.string().max(5_000), bought: z.literal("on").nullable() });

async function answer<T>(schema: z.ZodType<T>, input: Record<string, unknown>, run: (value: T) => Promise<Saved>): Promise<Saved> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false, message: RELOAD };
  const result = await run(parsed.data);
  refresh();
  return result;
}

export async function savePick(_prev: PickState, form: FormData): Promise<PickState> {
  return answer(pickInput, { symbol: form.get("symbol"), reason: form.get("reason"), note: form.get("note"), bought: form.get("bought") }, (v) =>
    logPick(db, { symbol: v.symbol, reason: v.reason, note: v.note, bought: v.bought === "on" }, new Date()));
}

export async function saveSale(_prev: PickState, form: FormData): Promise<PickState> {
  return answer(z.object({ id, reason: z.string().max(40) }), { id: form.get("id"), reason: form.get("reason") }, (v) => sellPick(db, v.id, v.reason, new Date()));
}

export async function undoPick(_prev: PickState, form: FormData): Promise<PickState> {
  return answer(z.object({ id }), { id: form.get("id") }, (v) => withdrawMyPick(db, v.id, new Date()));
}
