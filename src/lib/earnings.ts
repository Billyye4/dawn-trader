import type { PrismaClient } from "@/generated/prisma/client";
import { money } from "@/lib/format";

// Earnings results: whether a company's profit per share beat what analysts
// expected. Shown on the Screener for reading only. No rule, prompt or
// checklist item uses it; that would need its own research note first
// (docs/research/TEMPLATE.md).

export type EarningsOutcome = "beat" | "missed" | "met" | "unknown";

/** Reported against expected, in dollars per share. Differences under a hundredth of a cent count as equal. */
export function earningsOutcome(estimate: number | null, actual: number | null): EarningsOutcome {
  if (estimate === null || actual === null || !Number.isFinite(estimate) || !Number.isFinite(actual)) return "unknown";
  const difference = Math.round((actual - estimate) * 10_000);
  return difference > 0 ? "beat" : difference < 0 ? "missed" : "met";
}

export interface EarningsReport { reportDate: string; epsEstimate: number | null; epsActual: number | null }

/** Each symbol's latest stored report on or before an ET date. Symbols without one are left out. */
export async function lastReports(db: Pick<PrismaClient, "earningsEvent">, symbols: readonly string[], onOrBefore: string): Promise<Map<string, EarningsReport>> {
  const rows = await db.earningsEvent.findMany({
    where: { symbol: { in: [...symbols] }, reportDate: { lte: onOrBefore } },
    orderBy: { reportDate: "asc" },
    select: { symbol: true, reportDate: true, epsEstimate: true, epsActual: true },
  });
  return new Map(rows.map(({ symbol, ...report }) => [symbol, report])); // the latest wins
}

const longDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

/** One plain line about a stock's last report, e.g. "Nov 4, 2026, beat ($1.20 against $1.10 expected)". */
export function describeReport(report: EarningsReport | undefined): string {
  if (!report) return "no result stored yet";
  const { epsEstimate, epsActual } = report;
  const date = longDate(report.reportDate);
  if (epsActual === null) return `${date}, no result stored yet`;
  if (epsEstimate === null) return `${date}, ${money(epsActual)} a share, with no expected figure to compare`;
  const outcome = earningsOutcome(epsEstimate, epsActual);
  return `${date}, ${outcome === "met" ? "as expected" : outcome} (${money(epsActual)} against ${money(epsEstimate)} expected)`;
}
