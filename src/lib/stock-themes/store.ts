import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { planThemes, themesAt, type ThemeChangeRow, type ThemeMap, type ThemePlan } from "./changes";

// Reading and writing the stock-theme change log (StockThemeChange). What a
// change does is decided in changes.ts.

type Client = PrismaClient | Prisma.TransactionClient;

export const loadThemeChanges = (db: Client): Promise<ThemeChangeRow[]> => db.stockThemeChange.findMany({ orderBy: { id: "asc" } });

export const loadThemes = async (db: Client, now: Date): Promise<ThemeMap> => themesAt(await loadThemeChanges(db), now);

/**
 * Saves the submitted themes, planned again on what's stored now. Returns null
 * and saves nothing when they need the PIN and it wasn't checked: another save
 * may have given the stock its first theme since the page planned this one.
 */
export function saveThemes(db: PrismaClient, submitted: ThemeMap, pinChecked: boolean, now: Date): Promise<ThemePlan | null> {
  return db.$transaction(async (tx) => {
    const plan = planThemes(await loadThemeChanges(tx), submitted, now);
    if (plan.needsPin && !pinChecked) return null;
    await tx.stockThemeChange.updateMany({ where: { id: { in: plan.cancel }, cancelledAt: null, effectiveAt: { gt: now } }, data: { cancelledAt: now } });
    for (const c of plan.changes) await tx.stockThemeChange.create({ data: { ...c, requestedAt: now } });
    return plan;
  });
}

/** Cancels one waiting change. Returns false when it isn't waiting any more. */
export async function cancelTheme(db: PrismaClient, id: number, now: Date): Promise<boolean> {
  const { count } = await db.stockThemeChange.updateMany({ where: { id, cancelledAt: null, effectiveAt: { gt: now } }, data: { cancelledAt: now } });
  return count === 1;
}

/** Stocks whose theme matters: watched, or held at the last account reading. */
export async function themedSymbols(db: Client): Promise<string[]> {
  const [watched, snapshot] = await Promise.all([
    db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true } }),
    db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: { where: { quantity: { gt: 0 } }, select: { symbol: true } } } }),
  ]);
  return [...new Set([...watched, ...(snapshot?.positions ?? [])].map((s) => s.symbol))].sort();
}

/** What to say after adding stocks that have no theme, or null. */
export async function missingThemeText(db: Client, symbols: readonly string[], now: Date): Promise<string | null> {
  const themes = await loadThemes(db, now);
  const missing = symbols.filter((s) => !themes.has(s));
  if (missing.length === 0) return null;
  const one = missing.length === 1;
  return `${missing.join(", ")} ${one ? "has" : "have"} no stock theme yet. Dawn can't buy ${one ? "it" : "them"} until you set one in Settings.`;
}
