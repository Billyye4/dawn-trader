import type { PrismaClient } from "@/generated/prisma/client";
import { loadWaiting } from "@/lib/approvals/inbox";
import type { Ceilings } from "@/lib/checklist/limits";
import { BLOCKED_DETAIL, STOPPED_MID_RUN_DETAIL } from "@/lib/agent/run";
import { UNSEEN_ORDER } from "@/lib/dashboard/orders";
import { etDate } from "@/lib/et-date";
import { openEntries } from "@/lib/execution/entries";
import { HELD_EVERY_MS, isHeld, NO_STOP, unprotectedSince } from "@/lib/execution/stops";
import { readKillSwitch } from "@/lib/kill-switch";
import { sessionLabel } from "@/lib/market-session";
import { OPEN_MINUTES } from "@/lib/market-calendar";
import { etToUtc } from "@/lib/worker/schedule";
import type { AlertKind } from "./kinds";
import { loadPreferences } from "./preferences";

// Which events deserve an alert right now. It only reads the database, and it
// names each event with a key that stays the same on every tick, so
// deliver.ts can alert once per event.

/** Older events are never alerted: after a day off, yesterday's news isn't urgent. */
export const MAX_AGE_MS = 12 * 60 * 60_000;
/** An agent run takes 3 minutes at most, so one this old was cut off. It blocks every later run. */
export const STUCK_RUN_MS = 30 * 60_000;
export const FAILURES_IN_A_ROW = 3;

/** A sale not done, or a stop not checked, for this long is worth an alert. */
export const UNPROTECTED_AFTER_MS = 5 * 60_000;

export interface AlertEvent {
  key: string;
  kind: AlertKind;
}

export async function dueAlerts(db: PrismaClient, now: Date, ceilings: Ceilings | null): Promise<AlertEvent[]> {
  const oldest = new Date(now.getTime() - MAX_AGE_MS);
  const preferences = await loadPreferences(db);
  /** From when this kind's events count, or null when it's turned off. */
  const from = (kind: keyof typeof preferences): Date | null => {
    const { on, changedAt } = preferences[kind];
    return !on ? null : changedAt && changedAt > oldest ? changedAt : oldest;
  };
  const events: AlertEvent[] = [];

  // Orders saved by the same refresh share a time, so they make one alert.
  const orders = await db.brokerOrder.findMany({
    where: { ...UNSEEN_ORDER, firstSeenAt: { gte: oldest } }, distinct: ["firstSeenAt"], select: { firstSeenAt: true }, orderBy: { firstSeenAt: "asc" },
  });
  for (const o of orders) events.push({ key: `unknown-order:${o.firstSeenAt.toISOString()}`, kind: "unknown-order" });

  const problems = await db.order.findMany({ where: { problemAt: { gte: oldest } }, select: { id: true, problemAt: true }, orderBy: { id: "asc" } });
  for (const o of problems) events.push({ key: `order-problem:${o.id}:${o.problemAt!.toISOString()}`, kind: "order-problem" });
  // A preview that didn't match stops Dawn before there's an order to point at.
  const previews = await db.riskEvent.findMany({ where: { rule: "preview", ts: { gte: oldest } }, select: { id: true }, orderBy: { id: "asc" } });
  for (const p of previews) events.push({ key: `order-problem:preview:${p.id}`, kind: "order-problem" });

  const updateFrom = from("order-update");
  if (updateFrom) {
    const finished = await db.order.findMany({ where: { side: "buy", finishedAt: { gte: updateFrom }, NOT: { status: "not-sent", looks: { gt: 0 } } }, select: { id: true }, orderBy: { id: "asc" } });
    for (const o of finished) events.push({ key: `order-update:${o.id}`, kind: "order-update" });
  }

  const exitFrom = from("exit");
  if (exitFrom) {
    const sold = await db.order.findMany({ where: { side: "sell", finishedAt: { gte: exitFrom }, filledQty: { gt: 0 } }, select: { id: true }, orderBy: { id: "asc" } });
    for (const o of sold) events.push({ key: `exit:${o.id}`, kind: "exit" });
  }
  const splitFrom = from("split");
  if (splitFrom) {
    const found = await db.stockSplit.findMany({ where: { foundAt: { gte: splitFrom } }, select: { id: true, symbol: true }, orderBy: { id: "asc" } });
    // Research downloads can find splits in stocks you don't follow.
    const followed = found.length === 0 ? [] : [...(await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } })), ...(await openEntries(db)).map((e) => e.entry)].map((s) => s.symbol);
    for (const s of found) if (followed.includes(s.symbol)) events.push({ key: `split:${s.id}`, kind: "split" });
  }
  for (const key of await unprotected(db, now)) events.push({ key, kind: "exit-problem" });

  const approvalFrom = from("approval");
  const asked = new Set<number>();
  if (approvalFrom) {
    for (const { pick, state } of await loadWaiting(db, ceilings, now)) {
      if (state === "waiting" && pick.createdAt >= approvalFrom) asked.add(pick.agentRunId);
    }
    for (const id of asked) events.push({ key: `approval:${id}`, kind: "approval" });
    // A run you were already asked about gets no second alert, even after you've answered.
    for (const a of await db.alert.findMany({ where: { kind: "approval", createdAt: { gte: oldest } }, select: { key: true } })) asked.add(Number(a.key.split(":")[1]));
  }

  const suggestionsFrom = from("suggestions");
  if (suggestionsFrom) {
    const runs = await db.agentRun.findMany({
      where: { scheduleKey: { not: null }, status: "ok", finishedAt: { gte: suggestionsFrom }, suggestions: { some: { source: "agent" } } }, select: { id: true },
    });
    for (const r of runs) if (!asked.has(r.id)) events.push({ key: `suggestions:${r.id}`, kind: "suggestions" });
  }

  const agentFrom = from("agent");
  if (agentFrom) {
    const runs = await db.agentRun.findMany({
      where: {
        OR: [
          // Not the ones you stopped yourself with the kill switch, and not the
          // ordinary skips (no candidates), which need nothing from you.
          { scheduleKey: { not: null }, finishedAt: { gte: agentFrom }, status: "failed",
            // "not equal" alone would also drop runs with no detail at all.
            AND: { OR: [{ detail: null }, { detail: { not: STOPPED_MID_RUN_DETAIL } }] } },
          { scheduleKey: { not: null }, finishedAt: { gte: agentFrom }, status: "skipped", detail: BLOCKED_DETAIL },
          { status: "running", startedAt: { gte: agentFrom, lte: new Date(now.getTime() - STUCK_RUN_MS) } },
        ],
      },
      select: { id: true },
    });
    for (const r of runs) events.push({ key: `agent:${r.id}`, kind: "agent" });
  }

  const refreshFrom = from("refresh");
  if (refreshFrom) {
    // Quotes and the portfolio usually fail together, so one alert covers both.
    for (const kind of ["quotes", "portfolio"]) {
      const lastGood = await db.ingestRun.findFirst({ where: { kind, status: { in: ["ok", "partial"] } }, orderBy: { id: "desc" }, select: { id: true } });
      const failed = await db.ingestRun.findMany({
        where: { kind, status: "failed", id: { gt: lastGood?.id ?? 0 } }, orderBy: { id: "desc" }, take: FAILURES_IN_A_ROW, select: { startedAt: true },
      });
      if (failed.length === FAILURES_IN_A_ROW && failed[0].startedAt >= refreshFrom) {
        events.push({ key: `refresh:${kind}:${lastGood?.id ?? 0}`, kind: "refresh" });
        break;
      }
    }
  }

  const backupFrom = from("backup");
  if (backupFrom) {
    // A failed job is retried every few minutes; once a day is enough.
    const failed = await db.maintenanceRun.findMany({ where: { status: "failed", startedAt: { gte: backupFrom } }, select: { kind: true, startedAt: true } });
    for (const key of new Set(failed.map((f) => `backup:${f.kind}:${etDate(f.startedAt)}`))) events.push({ key, kind: "backup" });
  }
  return events;
}

/** A key for each stock whose sale is overdue or that has no stop at the broker, and one for the day when prices aren't being checked. */
async function unprotected(db: PrismaClient, now: Date): Promise<string[]> {
  const open = await openEntries(db);
  // After "Halt everything", nothing being sold is what you asked for.
  if (open.length === 0 || (await readKillSwitch(db)).exitsHalted) return [];
  const late = (since: Date) => now.getTime() - since.getTime() >= UNPROTECTED_AFTER_MS;
  const keys = open.flatMap(({ entry, check }) => (check?.dueSince && late(check.dueSince) ? [`exit-late:${entry.id}:${check.dueSince.toISOString()}`] : []));
  if (sessionLabel(now).open) {
    const opened = etToUtc(etDate(now), OPEN_MINUTES);
    const latest = (...times: (Date | null | undefined)[]) => new Date(Math.max(...times.map((t) => t?.getTime() ?? 0)));
    for (const e of open) {
      const since = unprotectedSince(e);
      if (e.check?.rule === NO_STOP && late(latest(opened, since))) keys.push(`no-stop:${e.entry.id}:${since.toISOString()}`);
    }
    // While the broker holds the stop, Dawn looks less often on purpose.
    const quiet = (e: (typeof open)[number]) => (isHeld(e.stop) ? HELD_EVERY_MS : 0);
    if (open.some((e) => late(new Date(latest(opened, e.entry.finishedAt ?? e.entry.startedAt, e.check?.checkedAt).getTime() + quiet(e))))) keys.push(`exit-unchecked:${etDate(now)}`);
  }
  return keys;
}
