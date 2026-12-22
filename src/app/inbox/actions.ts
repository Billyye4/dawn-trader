"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { approvalCeilings } from "@/lib/approvals/check";
import { answerPractice, approve, NOTE_MAX, reject, withdraw, type Answer } from "@/lib/approvals/store";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { canSendOrders } from "@/lib/execution/make-broker";
import { assertSession, SessionError } from "@/lib/security/action-guard";

// Your answers in the inbox. Like every Server Action, each checks the session
// and validates its own input. None of them sends an order: the order loop does
// that later, after checking everything again (src/lib/execution/send.ts).

export type AnswerState = Answer | null;

const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const amount = z.coerce.number().int().positive().max(1_000_000_000);
const approveInput = z.object({ id, quantity: amount, limitCents: amount });
const rejectInput = z.object({ id, note: z.string().max(NOTE_MAX, `Keep the note under ${NOTE_MAX} characters.`).nullable() });
const practiceInput = z.object({ id, answer: z.enum(["yes", "no"]) });

const RELOAD = "Something was missing. Reload the page and try again.";

/** The shared shape: session, then input, then the answer. A refusal refreshes too, so you see why. */
async function answer<T>(schema: z.ZodType<T>, input: Record<string, unknown>, run: (value: T) => Promise<Answer>): Promise<Answer> {
  try {
    await assertSession();
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues.find((i) => i.path[0] === "note")?.message ?? RELOAD };
  const result = await run(parsed.data);
  refresh();
  return result;
}

export async function approvePick(_prev: AnswerState, form: FormData): Promise<AnswerState> {
  return answer(approveInput, { id: form.get("id"), quantity: form.get("quantity"), limitCents: form.get("limitCents") }, (v) =>
    approve(db, v.id, { quantity: v.quantity, limitCents: v.limitCents }, form.get("pin"), approvalCeilings(env), new Date(), canSendOrders(env)));
}

export async function rejectPick(_prev: AnswerState, form: FormData): Promise<AnswerState> {
  return answer(rejectInput, { id: form.get("id"), note: form.get("note") }, (v) => reject(db, v.id, v.note, new Date()));
}

export async function withdrawPick(_prev: AnswerState, form: FormData): Promise<AnswerState> {
  return answer(z.object({ id }), { id: form.get("id") }, (v) => withdraw(db, v.id, new Date()));
}

export async function practisePick(_prev: AnswerState, form: FormData): Promise<AnswerState> {
  return answer(practiceInput, { id: form.get("id"), answer: form.get("answer") }, (v) => answerPractice(db, v.id, v.answer === "yes", new Date()));
}
