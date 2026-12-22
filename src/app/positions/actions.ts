"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { settleNotSent, type Settled } from "@/lib/execution/track";
import { assertSession, SessionError } from "@/lib/security/action-guard";

const input = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** Your answer, with the PIN, that an order Dawn lost track of isn't in the Robinhood app. */
export async function answerNotSent(_prev: Settled | null, form: FormData): Promise<Settled> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  const id = input.safeParse(form.get("id"));
  if (!id.success) return { ok: false, message: "Something was missing. Reload the page and try again." };
  const result = await settleNotSent(db, id.data, form.get("pin"), new Date());
  refresh();
  return result;
}
