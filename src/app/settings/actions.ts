"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { formatEt, formatLimit, fromDisplay, LIMIT_KEYS, LIMIT_META, planCancel, planEdit, type LimitKey } from "@/lib/checklist/limit-edits";
import { ALERT_TEXT, OPTIONAL_KINDS, type OptionalKind } from "@/lib/alerts/kinds";
import { savePreferences } from "@/lib/alerts/preferences";
import { senderFor } from "@/lib/alerts/toast";
import { pretendInput, pretendLabel } from "@/lib/agent/pretend-amount";
import { writePretendCents } from "@/lib/agent/pretend-cookie";
import { applyPlan, cancelPending, loadLimitChanges } from "@/lib/checklist/limit-store";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { turnOff } from "@/lib/kill-switch";
import { reserveInput, setReserve } from "@/lib/reserve";
import { assertSession, SessionError } from "@/lib/security/action-guard";
import { changePin, checkPin, pinStatus, setFirstPin } from "@/lib/security/pin";
import { planThemes } from "@/lib/stock-themes/changes";
import { isStockTheme, type StockThemeId, stockThemeName } from "@/lib/stock-themes/list";
import { cancelTheme, loadThemeChanges, saveThemes, themedSymbols } from "@/lib/stock-themes/store";

// Changes to the cash reserve from Settings. Like every Server Action, it
// checks the session and validates its own input before touching the database.
//
// Until phase 5 nothing can trade, so raising and lowering both apply at once.
// From phase 5, lowering the reserve frees cash for orders, so it will follow
// the risk-limit rule: PIN, effective at the next session (ARCHITECTURE.md).

export type ReserveState = { ok: boolean; message: string } | null;
export type ActionState = ReserveState;

/** The session check every action starts with: a message when it fails, null when it passes. */
async function sessionProblem(): Promise<ActionState> {
  try {
    await assertSession();
    return null;
  } catch (err) {
    if (err instanceof SessionError) return { ok: false, message: err.message };
    throw err;
  }
}

export async function saveReserve(_prev: ReserveState, formData: FormData): Promise<ReserveState> {
  const denied = await sessionProblem();
  if (denied) return denied;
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

/** The pretend amount dollar scoring uses. A display choice kept in this browser; nothing in the database changes. */
export async function savePretendAmount(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const parsed = pretendInput.safeParse(formData.get("amount"));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0].message };
  await writePretendCents(parsed.data);
  refresh();
  return { ok: true, message: `Saved: ${pretendLabel(parsed.data)} per pick.` };
}

// ---- Kill switch and alerts ----

/** Turns the kill switch off. The riskier direction, so it needs the PIN. */
export async function turnKillSwitchOff(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const result = await turnOff(db, formData.get("pin"), new Date());
  if (result.ok) refresh();
  return result;
}

const box = z.literal("on").nullable();

/** Which optional alerts are on. An unticked box sends nothing, so the form also names itself. */
export async function saveAlerts(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const wanted = {} as Record<OptionalKind, boolean>;
  for (const kind of OPTIONAL_KINDS) {
    const value = box.safeParse(formData.get(kind));
    if (formData.get("form") !== "alerts" || !value.success) return { ok: false, message: "Nothing saved. Reload the page and try again." };
    wanted[kind] = value.data === "on";
  }
  const changed = await savePreferences(db, wanted, new Date());
  if (changed === 0) return { ok: true, message: "No change." };
  refresh();
  return { ok: true, message: "Saved." };
}

export async function sendTestAlert(): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const result = await senderFor(env.DATABASE_URL)(ALERT_TEXT.test);
  return result.shown
    ? { ok: true, message: "Sent. If you don't see it, check that Do Not Disturb is off and look in Windows' notification list." }
    : { ok: false, message: result.error };
}

// ---- Risk limits ----
//
// Safer changes apply at once with no PIN. Riskier ones need the PIN and take
// effect at the next regular-session open (ARCHITECTURE.md, "Approvals and
// limits"). Each change is appended to RiskLimitChange.

const list = (items: string[]) => items.join("; ");

export async function saveLimits(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const now = new Date();
  const submitted: Partial<Record<LimitKey, number>> = {};
  for (const key of LIMIT_KEYS) {
    const raw = formData.get(key);
    if (raw === null) continue;
    const value = typeof raw === "string" ? fromDisplay(key, raw) : null;
    if (value === null) {
      const decimals = ["dollars", "percent", "multiple", "ratio"].includes(LIMIT_META[key].unit) ? " with up to 2 decimals" : " as a whole number";
      return { ok: false, message: `${LIMIT_META[key].label}: enter a number${decimals}.` };
    }
    submitted[key] = value;
  }
  const plan = planEdit(await loadLimitChanges(db), submitted, now);
  if (!plan.ok) return { ok: false, message: plan.problems.join(" ") };
  if (plan.changes.length === 0) return { ok: true, message: "No change." };
  if (plan.needsPin) {
    const check = await checkPin(db, formData.get("pin"), now);
    if (!check.ok) return { ok: false, message: `Nothing saved. ${check.message}` };
  }
  await applyPlan(db, plan, now);
  refresh();
  const safer = plan.changes.filter((c) => !c.riskier).map((c) => `${LIMIT_META[c.key].label} ${formatLimit(c.key, c.newValue)}`);
  const riskier = plan.changes.filter((c) => c.riskier).map((c) => `${LIMIT_META[c.key].label} ${formatLimit(c.key, c.newValue)}`);
  const parts = ["Saved."];
  if (safer.length) parts.push(`In effect now: ${list(safer)}.`);
  if (riskier.length) parts.push(`From ${formatEt(plan.opensAt)}: ${list(riskier)}.`);
  return { ok: true, message: parts.join(" ") };
}

const idInput = z.coerce.number().int().positive();

/** Cancels a pending (riskier) change. Cancelling is the safer direction, so it needs no PIN. */
export async function cancelPendingLimit(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const id = idInput.safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "That change couldn't be found." };
  const now = new Date();
  const plan = planCancel(await loadLimitChanges(db), id.data, now);
  if (!plan.ok) return { ok: false, message: plan.problems.join(" ") };
  const cancelled = await cancelPending(db, id.data, now);
  if (!cancelled) return { ok: false, message: "That change isn't pending any more." };
  refresh();
  return { ok: true, message: "Cancelled. The current value stays." };
}

// ---- Stock themes ----
//
// A stock's first theme applies at once. Moving it to another needs the PIN and
// waits for the next regular-session open (src/lib/stock-themes/changes.ts).

const THEME_FIELD = "theme:";

export async function saveStockThemes(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const now = new Date();
  const known = new Set(await themedSymbols(db));
  const submitted = new Map<string, StockThemeId>();
  for (const [field, value] of formData) {
    if (!field.startsWith(THEME_FIELD) || value === "") continue; // "" is a stock still without a theme
    const symbol = field.slice(THEME_FIELD.length);
    if (typeof value !== "string" || !isStockTheme(value) || !known.has(symbol)) return { ok: false, message: "Nothing saved. Reload the page and try again." };
    submitted.set(symbol, value);
  }
  const plan = planThemes(await loadThemeChanges(db), submitted, now);
  if (plan.changes.length === 0) return { ok: true, message: "No change." };
  if (plan.needsPin) {
    const check = await checkPin(db, formData.get("pin"), now);
    if (!check.ok) return { ok: false, message: `Nothing saved. ${check.message}` };
  }
  const saved = await saveThemes(db, submitted, plan.needsPin, now);
  if (!saved) return { ok: false, message: "Nothing saved. The themes changed in the meantime. Reload the page and try again." };
  refresh();
  const named = (first: boolean) => saved.changes.filter((c) => (c.oldTheme === null) === first).map((c) => `${c.symbol} is in ${stockThemeName(c.newTheme)}`);
  const parts = ["Saved."];
  if (named(true).length) parts.push(`In effect now: ${list(named(true))}.`);
  if (named(false).length) parts.push(`From ${formatEt(saved.opensAt)}: ${list(named(false))}.`);
  return { ok: true, message: parts.join(" ") };
}

/** Cancels a waiting theme change. The stock stays where it is, so it needs no PIN. */
export async function cancelPendingTheme(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const id = idInput.safeParse(formData.get("id"));
  if (!id.success) return { ok: false, message: "That change couldn't be found." };
  if (!(await cancelTheme(db, id.data, new Date()))) return { ok: false, message: "That change isn't pending any more." };
  refresh();
  return { ok: true, message: "Cancelled. The stock keeps its current theme." };
}

/** Sets the first PIN, or changes it after checking the current one. */
export async function savePin(_prev: ActionState, formData: FormData): Promise<ActionState> {
  const denied = await sessionProblem();
  if (denied) return denied;
  const now = new Date();
  const next = formData.get("newPin");
  const confirm = formData.get("confirmPin");
  if (typeof next !== "string" || typeof confirm !== "string") return { ok: false, message: "Enter the new PIN twice." };
  if (next !== confirm) return { ok: false, message: "The two new PINs don't match." };
  const status = await pinStatus(db, now);
  const result = status.set ? await changePin(db, formData.get("currentPin"), next, now) : await setFirstPin(db, next, now);
  if (result.ok) refresh();
  return result;
}
