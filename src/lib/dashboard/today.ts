import { workerCheck, type WorkerState } from "@/lib/worker/heartbeat";
import { budgetUsage } from "@/lib/agent/budget";
import type { PrismaClient } from "@/generated/prisma/client";
import { CALENDAR_THROUGH, calendarDaysLeft } from "@/lib/market-calendar";
import { etParts, etToUtc, inRefreshWindow } from "@/lib/worker/schedule";
import { approvalsReading, unexpectedOrders } from "./orders";

// What the Today screen reads: the account, what happened recently, and
// whether the data behind it can be trusted. Each takes the clock as an
// argument so tests can fix it.

export interface AccountPoint {
  ts: Date;
  value: number;
}

export interface AccountSummary {
  value: number;
  cash: number;
  buyingPower: number;
  ts: Date;
  /** Change since the last snapshot before today (ET), when there is one. */
  change: { amount: number; fraction: number } | null;
  /** Up to `points` snapshots over the last 30 days, oldest first. */
  history: AccountPoint[];
}

const DAY_MS = 86_400_000;

/** Start of the ET calendar day containing `now`. */
export function etStartOfDay(now: Date): Date {
  return etToUtc(etParts(now).date, 0);
}

/** Start of the ET calendar month containing `now`. */
export function etStartOfMonth(now: Date): Date {
  return etToUtc(`${etParts(now).date.slice(0, 8)}01`, 0);
}

/** Keeps at most `max` points, evenly spaced, always including the last. */
export function thin<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]);
}

export async function accountSummary(db: PrismaClient, now: Date, points = 160): Promise<AccountSummary | null> {
  const latest = await db.portfolioSnapshot.findFirst({ where: { ts: { lte: now } }, orderBy: { ts: "desc" } });
  if (!latest) return null;
  const baseline = await db.portfolioSnapshot.findFirst({
    where: { ts: { lt: etStartOfDay(now) } },
    orderBy: { ts: "desc" },
  });
  const rows = await db.portfolioSnapshot.findMany({
    where: { ts: { gte: new Date(now.getTime() - 30 * DAY_MS), lte: now } },
    orderBy: { ts: "asc" },
    select: { ts: true, accountValue: true },
  });
  const change =
    baseline && baseline.accountValue > 0
      ? {
          amount: latest.accountValue - baseline.accountValue,
          fraction: (latest.accountValue - baseline.accountValue) / baseline.accountValue,
        }
      : null;
  return {
    value: latest.accountValue,
    cash: latest.cash,
    buyingPower: latest.buyingPower,
    ts: latest.ts,
    change,
    history: thin(rows, points).map((r) => ({ ts: r.ts, value: r.accountValue })),
  };
}

// ---- Activity ----

export type ActivityKind = "bars" | "quotes" | "portfolio" | "research-bars" | "earnings" | "earnings-history" | "earnings-check" | "research-earnings" | "backup" | "verify";

export interface ActivityItem {
  kind: ActivityKind;
  status: string;
  /** How many runs this row stands for; repeated routine runs are grouped. */
  count: number;
  at: Date;
  title: string;
  detail: string | null;
  costUsd: number;
}

interface RunRow {
  kind: string;
  status: string;
  startedAt: Date;
  written?: number;
  rejected?: number;
  costUsd?: number | null;
  detail: string | null;
}

const NOUN: Record<ActivityKind, string> = {
  quotes: "Quotes",
  portfolio: "Portfolio",
  bars: "Daily bars",
  "research-bars": "Research history",
  earnings: "Earnings calendar",
  "earnings-history": "Past earnings",
  "earnings-check": "Earnings history check",
  "research-earnings": "Research earnings",
  backup: "Backup",
  verify: "Restore check",
};

function describe(kind: ActivityKind, status: string, runs: RunRow[]): Pick<ActivityItem, "title" | "detail"> {
  const count = runs.length;
  const times = count > 1 ? ` ${count} times` : "";
  const written = runs.reduce((n, r) => n + (r.written ?? 0), 0);
  const rejected = runs.reduce((n, r) => n + (r.rejected ?? 0), 0);
  if (kind === "backup") {
    if (status === "ok") return { title: `Backup saved${times}`, detail: runs[0].detail };
    if (status === "skipped") return { title: "Backup skipped", detail: runs[0].detail };
    return { title: "Backup failed", detail: runs[0].detail };
  }
  if (kind === "verify") {
    if (status === "ok") return { title: `Restore check passed${times}`, detail: runs[0].detail };
    return { title: "Restore check failed", detail: runs[0].detail };
  }
  if (!(kind in NOUN)) return { title: `${kind} run ${status}`, detail: runs[0].detail };
  if (status === "failed") return { title: `${NOUN[kind]} refresh failed`, detail: runs[0].detail };
  if (status === "running") return { title: `${NOUN[kind]} refreshing`, detail: null };
  if (kind === "earnings-check") return { title: `${NOUN[kind]} finished${times}`, detail: null };
  const unit = kind === "bars" || kind === "research-bars" ? "bar" : kind === "quotes" ? "quote" : kind === "earnings" ? "report date" : kind === "earnings-history" || kind === "research-earnings" ? "report" : "snapshot";
  const parts = [`${written} ${unit}${written === 1 ? "" : "s"} saved`];
  if (rejected > 0) parts.push(`${rejected} rejected`);
  return { title: `${NOUN[kind]} refreshed${times}`, detail: parts.join(", ") };
}

/**
 * Recent runs, newest first. Back-to-back successful runs of the same kind
 * collapse into one row ("Quotes refreshed 12 times"); failures never do, so
 * each one stays visible with its reason.
 */
export function groupActivity(runs: RunRow[], limit: number): ActivityItem[] {
  const sorted = [...runs].sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  const groups: RunRow[][] = [];
  for (const run of sorted) {
    const last = groups.at(-1);
    const groupable = run.status === "ok";
    if (last && groupable && last[0].kind === run.kind && last[0].status === run.status) last.push(run);
    else groups.push([run]);
  }
  return groups.slice(0, limit).map((g) => {
    const kind = g[0].kind as ActivityKind;
    return {
      kind,
      status: g[0].status,
      count: g.length,
      at: g[0].startedAt,
      costUsd: g.reduce((n, r) => n + (r.costUsd ?? 0), 0),
      ...describe(kind, g[0].status, g),
    };
  });
}

export async function recentActivity(db: PrismaClient, now: Date, limit = 10): Promise<ActivityItem[]> {
  const since = new Date(now.getTime() - 14 * DAY_MS);
  const [ingest, maintenance] = await Promise.all([
    db.ingestRun.findMany({ where: { startedAt: { gte: since, lte: now } }, orderBy: { startedAt: "desc" }, take: 400 }),
    db.maintenanceRun.findMany({ where: { startedAt: { gte: since, lte: now } }, orderBy: { startedAt: "desc" }, take: 60 }),
  ]);
  return groupActivity([...ingest, ...maintenance], limit);
}

// ---- Health ----

export interface HealthCheck {
  name: string;
  ok: boolean;
  /** When this last happened, or null if it never has. */
  at: Date | null;
  text: string;
}

export interface Health {
  ok: boolean;
  checks: HealthCheck[];
  spend: { monthUsd: number; runs: number };
}

const HOUR_MS = 3_600_000;
/** Days before the market calendar runs out that Today starts saying so. */
export const CALENDAR_WARN_DAYS = 60;

/** `worker` is the heartbeat's reading (see worker/heartbeat.ts); left out, there's no Worker line. */
export async function health(db: PrismaClient, now: Date, worker?: WorkerState): Promise<Health> {
  const latest = (kind: string) =>
    db.ingestRun.findFirst({ where: { kind, startedAt: { lte: now } }, orderBy: { startedAt: "desc" } });
  const latestOk = (kind: string) =>
    db.ingestRun.findFirst({ where: { kind, status: { in: ["ok", "partial"] }, startedAt: { lte: now } }, orderBy: { startedAt: "desc" } });
  const latestMaint = (kind: string, status?: string) =>
    db.maintenanceRun.findFirst({ where: { kind, status, startedAt: { lte: now } }, orderBy: { startedAt: "desc" } });

  const [quotes, quotesOk, any, backup, backupOk, verify, spend, orders, approvals] = await Promise.all([
    latest("quotes"),
    latestOk("quotes"),
    db.ingestRun.findFirst({ where: { startedAt: { lte: now } }, orderBy: { startedAt: "desc" } }),
    latestMaint("backup"),
    latestMaint("backup", "ok"),
    latestMaint("verify"),
    db.ingestRun.aggregate({
      where: { startedAt: { gte: etStartOfMonth(now), lte: now } },
      _sum: { costUsd: true },
      _count: true,
    }),
    unexpectedOrders(db),
    approvalsReading(db, now),
  ]);

  const checks: HealthCheck[] = [];

  // Worker: is it running at all? Prices can look fine for days on a weekend.
  if (worker) checks.push(workerCheck(worker, now));

  // Prices: fresh enough for the session we're in.
  const pricesAt = quotesOk?.startedAt ?? null;
  const staleAfter = inRefreshWindow(now) ? 2 * HOUR_MS : 4 * 24 * HOUR_MS;
  checks.push({
    name: "Prices",
    at: pricesAt,
    ok: pricesAt !== null && now.getTime() - pricesAt.getTime() < staleAfter && quotes?.status !== "failed",
    text:
      pricesAt === null
        ? "No quotes yet. Start the worker with npm run worker."
        : quotes?.status === "failed"
          ? "The last quote refresh failed."
          : now.getTime() - pricesAt.getTime() >= staleAfter
            ? "Quotes are old. Is the worker running?"
            : "Quotes are current.",
  });

  // Broker: did the most recent call of any kind get through?
  checks.push({
    name: "Broker",
    at: any?.startedAt ?? null,
    ok: any !== null && any.status !== "failed",
    text:
      any === null
        ? "Not reached yet."
        : any.status === "failed"
          ? (any.detail ?? "The last call failed.")
          : any.provider === "robinhood"
            ? "Connected through the Claude CLI."
            : `Generated prices (${any.provider} provider), not a real broker.`,
  });

  // Orders: any in the agentic account that Dawn didn't place, and whether
  // Robinhood holds orders for approval (docs/research/unattended-orders.md).
  const approvalText =
    approvals === null
      ? "Robinhood's trade approvals setting hasn't been read yet."
      : `Robinhood trade approvals are ${approvals.on ? "on" : "off"}.`;
  checks.push({
    name: "Orders",
    at: approvals?.at ?? null,
    ok: orders.total === 0,
    text:
      orders.total === 0
        ? `No orders Dawn didn't place. ${approvalText}`
        : `${orders.total} order${orders.total === 1 ? "" : "s"} Dawn didn't place. See the alert above. ${approvalText}`,
  });

  // Backups: one in the last day and a half.
  const backupAt = backupOk?.startedAt ?? null;
  checks.push({
    name: "Backup",
    at: backupAt,
    ok: backupAt !== null && now.getTime() - backupAt.getTime() < 36 * HOUR_MS && backup?.status !== "failed",
    text:
      backup?.status === "failed"
        ? (backup.detail ?? "The last backup failed.")
        : backupAt === null
          ? "No backup yet."
          : now.getTime() - backupAt.getTime() >= 36 * HOUR_MS
            ? "The last backup is more than a day old."
            : "Backed up within the last day.",
  });

  // Restore check: passed within about a week.
  checks.push({
    name: "Restore check",
    at: verify?.startedAt ?? null,
    ok: verify?.status === "ok" && now.getTime() - verify.startedAt.getTime() < 8 * 24 * HOUR_MS,
    text:
      verify === null
        ? "No backup has been restored yet."
        : verify.status !== "ok"
          ? (verify.detail ?? "The last restore check failed.")
          : now.getTime() - verify.startedAt.getTime() >= 8 * 24 * HOUR_MS
            ? "The last restore check is more than a week old."
            : "The newest backup restored and read back.",
  });

  // Market calendar: only when its holiday dates are about to run out, or have.
  // It's a problem only once they have; until then it's a reminder.
  const daysLeft = calendarDaysLeft(etParts(now).date);
  if (daysLeft < CALENDAR_WARN_DAYS) {
    checks.push({
      name: "Market calendar",
      at: now,
      ok: daysLeft >= 0,
      text: `Holiday dates ${daysLeft < 0 ? "ended" : "end"} on ${CALENDAR_THROUGH}. Add the next years from the NYSE's calendar in src/lib/market-calendar.ts.`,
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    spend: { monthUsd: (await budgetUsage(db, now)).totalUsd, runs: spend._count },
  };
}

// ---- Positions summary ----

export interface PositionRow {
  symbol: string;
  quantity: number;
  avgCost: number | null;
  marketValue: number;
  /** marketValue / quantity, the price the snapshot was valued at. */
  price: number;
  /** Unrealized P/L, when the average cost is known. */
  pnl: number | null;
  pnlFraction: number | null;
}

export interface PositionsView {
  ts: Date;
  accountValue: number;
  cash: number;
  buyingPower: number;
  positions: PositionRow[];
}

export async function latestPositions(db: PrismaClient, now: Date): Promise<PositionsView | null> {
  const snap = await db.portfolioSnapshot.findFirst({
    where: { ts: { lte: now } },
    orderBy: { ts: "desc" },
    include: { positions: { orderBy: { marketValue: "desc" } } },
  });
  if (!snap) return null;
  return {
    ts: snap.ts,
    accountValue: snap.accountValue,
    cash: snap.cash,
    buyingPower: snap.buyingPower,
    positions: snap.positions.map((p) => {
      const basis = p.avgCost === null ? null : p.avgCost * p.quantity;
      return {
        symbol: p.symbol,
        quantity: p.quantity,
        avgCost: p.avgCost,
        marketValue: p.marketValue,
        price: p.quantity === 0 ? 0 : p.marketValue / p.quantity,
        pnl: basis === null ? null : p.marketValue - basis,
        pnlFraction: basis === null || basis === 0 ? null : (p.marketValue - basis) / basis,
      };
    }),
  };
}
