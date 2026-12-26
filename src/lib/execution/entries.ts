import type { ExitCheck, Order, Prisma, PrismaClient, StockSplit } from "@/generated/prisma/client";
import { priceAfter, sharesAfter, type Ratio } from "@/lib/splits/ratio";
import { loadSplits, ratioSince } from "@/lib/splits/store";

// The shares Dawn bought and still has: each filled buy, less what its sales
// sold. Only these can ever be sold. Shares that were in the account before, or
// that you bought yourself, have no row here, so Dawn leaves them alone.
//
// An order keeps the numbers you approved, for good. After a stock split those
// are on the old scale, so everything that acts on a position uses today's
// numbers from here, never the ones on the row.

type Client = PrismaClient | Prisma.TransactionClient;

export interface OpenEntry {
  /** The buy, as you approved it. Its prices and share count may be from before a split: use the ones below. */
  entry: Order;
  /** Every order that sold or could sell its shares, stops at the broker included. */
  sales: Order[];
  /** Its stop at the broker, from when it's written down until it's finished. Null when there's none. */
  stop: Order | null;
  /** Whole shares bought and not sold yet, today. */
  remaining: number;
  /** The stop and target you approved, on today's scale. */
  stopCents: number;
  targetCents: number;
  /** The price you approved, on today's scale. */
  limitCents: number;
  /** Splits since it was bought, oldest first. */
  splits: StockSplit[];
  check: ExitCheck | null;
}

/** Part of a share that a split left over. Dawn only sells whole shares. */
export interface Leftover {
  symbol: string;
  quantity: number;
}

/** What rounding in a share count can amount to. */
const TINY = 1e-6;

/** Shares of a buy that haven't been sold, on the scale of `until`. It can include part of a share. */
const unsold = (entry: Order, sales: readonly Order[], splits: readonly StockSplit[], until?: Date): number =>
  sales.reduce((left, s) => left - sharesAfter(s.filledQty, ratioSince(splits, s.symbol, s.startedAt, until)), sharesAfter(entry.filledQty, ratioSince(splits, entry.symbol, entry.startedAt, until)));

const whole = (shares: number) => Math.floor(shares + TINY);

async function load(db: Client) {
  const rows = await db.order.findMany({
    where: { side: "buy", filledQty: { gt: 0 } }, orderBy: { id: "asc" }, include: { sales: { orderBy: { id: "asc" } }, exitCheck: true },
  });
  return { rows, splits: rows.length === 0 ? [] : await loadSplits(db, rows.map((r) => r.symbol)) };
}

/** Every buy with whole shares left, oldest first. */
export async function openEntries(db: Client): Promise<OpenEntry[]> {
  const { rows, splits } = await load(db);
  return rows.flatMap(({ sales, exitCheck, ...entry }) => {
    const remaining = whole(unsold(entry, sales, splits));
    if (remaining < 1) return [];
    const by = ratioSince(splits, entry.symbol, entry.startedAt);
    return [{
      entry, sales, stop: sales.find((s) => s.type === "stop" && s.finishedAt === null) ?? null, remaining, check: exitCheck, stopCents: priceAfter(entry.stopCents, by), targetCents: priceAfter(entry.targetCents, by), limitCents: priceAfter(entry.limitCents, by),
      splits: splits.filter((s) => s.symbol === entry.symbol && s.foundAt > entry.startedAt),
    }];
  });
}

/** The parts of a share that splits left over, by stock. */
export async function leftovers(db: Client): Promise<Leftover[]> {
  const { rows, splits } = await load(db);
  const by = new Map<string, number>();
  for (const entry of rows) {
    const left = unsold(entry, entry.sales, splits);
    const part = left - whole(left);
    if (part > TINY) by.set(entry.symbol, (by.get(entry.symbol) ?? 0) + part);
  }
  return [...by].map(([symbol, quantity]) => ({ symbol, quantity }));
}

/** What one split did to a position: whole shares and stop, before and after it. */
export interface SplitStep {
  ratio: Ratio;
  foundAt: Date;
  shares: [number, number];
  stopCents: [number, number];
}

export function splitSteps({ entry, sales, splits }: Pick<OpenEntry, "entry" | "sales" | "splits">): SplitStep[] {
  return splits.map((split, i) => {
    // Everything known up to and including this split, with only the sales made before it.
    const upTo = (known: StockSplit[]): [number, number] => {
      const by = ratioSince(known, entry.symbol, entry.startedAt);
      return [whole(unsold(entry, sales.filter((s) => s.startedAt <= split.foundAt), known)), priceAfter(entry.stopCents, by)];
    };
    const [before, after] = [upTo(splits.slice(0, i)), upTo(splits.slice(0, i + 1))];
    return { ratio: split, foundAt: split.foundAt, shares: [before[0], after[0]], stopCents: [before[1], after[1]] };
  });
}

/** What a share cost, in cents. The limit is the most it can have been, if the broker never said. */
export const entryCents = (entry: Pick<Order, "avgFillPrice" | "limitCents">): number =>
  entry.avgFillPrice === null ? entry.limitCents : Math.round(entry.avgFillPrice * 100);

/** The stocks Dawn is trying to sell right now, or should be. */
export async function symbolsToSell(db: Client): Promise<string[]> {
  return [...new Set((await openEntries(db)).filter((e) => e.check?.dueSince).map((e) => e.entry.symbol))];
}
