import { etDate } from "@/lib/et-date";
import type { BarInput, QuoteInput } from "@/lib/ingest/types";
import { closeMinutes, isTradingDay, OPEN_MINUTES } from "@/lib/market-calendar";
import { etParts, etToUtc } from "@/lib/worker/schedule";
import type { Candle } from "./robinhood";

// Judges what the price requests returned (requests.ts), for
// `npm run probe:robinhood -- --candles`. Pure functions that give counts and
// dates only, never a price, so the output is safe to paste.

export interface Finding {
  ok: boolean;
  text: string;
}

const CANDLE_MIN = 15;
/** Prices this close count as equal; anything more is a real difference. */
const SAME = 0.0001;
const same = (a: number, b: number) => Math.abs(a - b) <= SAME * Math.max(Math.abs(a), Math.abs(b));
const list = (symbols: string[]) => symbols.slice(0, 5).join(", ") + (symbols.length > 5 ? ` and ${symbols.length - 5} more` : "");

/** Every asked symbol came back, and nothing else did. */
export function coverage(what: string, asked: string[], got: string[]): Finding {
  const found = new Set(got);
  const missing = asked.filter((s) => !found.has(s));
  const extra = [...found].filter((s) => !asked.includes(s));
  if (missing.length === 0 && extra.length === 0) return { ok: true, text: `${what}: all ${asked.length} stocks came back` };
  return {
    ok: false,
    text: `${what}: ${[missing.length && `missing ${list(missing)}`, extra.length && `${extra.length} that weren't asked for`].filter(Boolean).join("; ")}`,
  };
}

type Ohlc = Pick<BarInput, "symbol" | "ts" | "open" | "high" | "low" | "close">;

/** Compares fresh daily candles with the ones Dawn already stored. */
export function matchesStored(fresh: Ohlc[], stored: Ohlc[]): Finding {
  const key = (b: Ohlc) => `${b.symbol} ${b.ts.toISOString().slice(0, 10)}`;
  const byDay = new Map(stored.map((b) => [key(b), b]));
  let compared = 0;
  const different: string[] = [];
  for (const b of fresh) {
    const old = byDay.get(key(b));
    if (!old) continue;
    compared++;
    if (!same(b.open, old.open) || !same(b.high, old.high) || !same(b.low, old.low) || !same(b.close, old.close)) different.push(key(b));
  }
  if (compared === 0) return { ok: false, text: "Daily candles: none to compare with the stored ones" };
  if (different.length === 0) return { ok: true, text: `Daily candles: ${compared} compared with the stored ones, all equal` };
  return { ok: false, text: `Daily candles: ${different.length} of ${compared} differ from the stored ones: ${list(different)}` };
}

/** The last trading day whose regular hours are over. */
export function lastFinishedDay(now: Date): string {
  for (let back = 0; back < 15; back++) {
    const day = etDate(new Date(now.getTime() - back * 86_400_000));
    if (isTradingDay(day) && etToUtc(day, closeMinutes(day)) <= now) return day;
  }
  throw new Error("No finished trading day in the last two weeks");
}

/** The regular session of an ET date, and how many 15-minute candles it has: 26, or 14 when it closes early. */
export function session(day: string): { start: Date; end: Date; candles: number } {
  const close = closeMinutes(day);
  return { start: etToUtc(day, OPEN_MINUTES), end: etToUtc(day, close), candles: (close - OPEN_MINUTES) / CANDLE_MIN };
}

/** Each stock has a full day of candles, on the quarter hour and inside regular hours. */
export function fullDay(candles: Pick<Candle, "symbol" | "ts">[], asked: string[], day: string): Finding[] {
  const { start, end, candles: expected } = session(day);
  const outside = candles.filter((c) => c.ts < start || c.ts >= end || etParts(c.ts).minutes % CANDLE_MIN !== 0);
  const short = asked.filter((s) => new Set(candles.filter((c) => c.symbol === s).map((c) => c.ts.getTime())).size !== expected);
  return [
    outside.length === 0
      ? { ok: true, text: `15-minute candles: all inside regular hours on ${day}` }
      : { ok: false, text: `15-minute candles: ${outside.length} are outside regular hours on ${day}, or off the quarter hour` },
    short.length === 0
      ? { ok: true, text: `15-minute candles: ${expected} for every stock, a full day` }
      : { ok: false, text: `15-minute candles: ${short.length} stocks don't have the expected ${expected}: ${list(short)}` },
  ];
}

/** Five years really reach back to the start. (An answer cut short is refused before this.) */
export function longHistory(bars: Pick<BarInput, "symbol" | "ts">[], asked: string[], from: string): Finding {
  // A stock that listed later starts later, so one that reaches back is enough to show the request works.
  const limit = Date.parse(`${from}T00:00:00Z`) + 10 * 86_400_000;
  const reach = asked.filter((s) => bars.some((b) => b.symbol === s && b.ts.getTime() <= limit)).length;
  return { ok: reach > 0, text: `Five years of daily candles: ${reach} of ${asked.length} stocks reach back to ${from}` };
}

/** One ticker Robinhood doesn't know mustn't cost the others their prices. */
export function survivesUnknown(got: string[], known: string): Finding {
  return got.includes(known)
    ? { ok: true, text: "An unknown ticker in the list: the other stock still came back" }
    : { ok: false, text: "An unknown ticker in the list: the other stock didn't come back either" };
}

export function quotesFinding(quotes: QuoteInput[]): Finding {
  const without = quotes.filter((q) => q.previousClose === null || q.previousClose === undefined).map((q) => q.symbol);
  return without.length === 0
    ? { ok: true, text: "Quotes: every one has its previous close" }
    : { ok: false, text: `Quotes: no previous close for ${list(without)}` };
}
