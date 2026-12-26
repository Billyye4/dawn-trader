"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { acknowledgeOrders } from "@/lib/dashboard/orders";
import { haltEverything, turnOn } from "@/lib/kill-switch";
import { assertSession, SessionError } from "@/lib/security/action-guard";

// Marks orders Dawn didn't place as seen, from the alert on Today. Like every
// Server Action, it checks the session and validates its own input. Marking an
// order seen only hides it from the alert; the row and its acknowledgement time
// stay in the database.

export type AcknowledgeState = { ok: boolean; message: string } | null;

export type StopState = { ok: boolean; message: string } | null;

/** Turns the kill switch on, from the header. The safer direction: no PIN, at once. Turning it off is in Settings. */
export async function stopNow(): Promise<StopState> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  try {
    await turnOn(db, "you", new Date());
  } catch {
    // Never leave this looking as if it worked.
    return { ok: false, message: "It couldn't be saved, so Dawn may not be stopped. Stop the worker instead: npm run worker:task -- -Stop" };
  }
  refresh();
  return { ok: true, message: "The kill switch is on." };
}

/** "Halt everything": also stops selling. At once and with no PIN, whether or not the switch is already on. */
export async function haltNow(): Promise<StopState> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  try {
    await haltEverything(db, "you", new Date());
  } catch {
    return { ok: false, message: "It couldn't be saved, so Dawn may still sell. Stop the worker instead: npm run worker:task -- -Stop" };
  }
  refresh();
  return { ok: true, message: "Everything is halted. Only a stop already held at the broker still protects your stocks." };
}

const acknowledgeInput = z.array(z.coerce.number().int().positive()).min(1).max(50);

export async function acknowledgeUnexpectedOrders(_prev: AcknowledgeState, formData: FormData): Promise<AcknowledgeState> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  const parsed = acknowledgeInput.safeParse(formData.getAll("id"));
  if (!parsed.success) return { ok: false, message: "Nothing to mark as seen. Reload the page and try again." };
  const count = await acknowledgeOrders(db, parsed.data, new Date());
  refresh();
  return { ok: true, message: count === 0 ? "Already marked as seen." : `Marked ${count} as seen.` };
}
