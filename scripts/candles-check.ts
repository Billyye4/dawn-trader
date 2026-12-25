import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bridgeRead, type BridgeCall } from "../src/lib/broker/cli-bridge";
import { coverage, fullDay, lastFinishedDay, longHistory, matchesStored, quotesFinding, survivesUnknown, type Finding } from "../src/lib/broker/candle-check";
import { dailyBarsCall, quarterHourCall, quotesCall } from "../src/lib/broker/requests";
import { parseCandles, parseDailyBars, parseQuotes, QUOTE_BATCH } from "../src/lib/broker/robinhood";
import type { CliUsage } from "../src/lib/claude-usage/read";
import { addDays, etDate } from "../src/lib/et-date";
import { session } from "../src/lib/worker/schedule";
import { compactTokens } from "../src/lib/format";

// npm run probe:robinhood -- --candles
//
// Asks Robinhood for prices with the requests Dawn uses (src/lib/broker/requests.ts)
// and checks the answers against what Dawn stored. Worth running again if Robinhood
// changes its tools. Reads the database without changing it,
// saves nothing, and prints counts and dates, never a price or account detail.
// Cost: six short Claude runs on Haiku, usually about two cents.

/** No such stock. */
const UNKNOWN = "ZZZZQX";

interface StoredBar { symbol: string; ts: Date; open: number; high: number; low: number; close: number }

function readStored(from: string): { symbols: string[]; bars: StoredBar[] } {
  const url = process.env.DATABASE_URL;
  if (!url?.startsWith("file:")) throw new Error("DATABASE_URL isn't set, so there's no stored history to compare with.");
  const db = new DatabaseSync(path.resolve(url.slice(5)), { readOnly: true });
  try {
    const watched = db.prepare('SELECT symbol FROM "Symbol" WHERE onWatchlist = 1 ORDER BY symbol').all().map((r) => String(r.symbol));
    const bars = db.prepare(`SELECT symbol, ts, open, high, low, close FROM "Bar" WHERE "interval" = 'day' AND ts >= ?`).all(from).map((r) => ({
      symbol: String(r.symbol), ts: new Date(String(r.ts)), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close),
    }));
    return { symbols: [...new Set([...watched, "SPY"])], bars };
  } finally {
    db.close();
  }
}

/** `read` and `print` are replaced in tests. */
export async function checkCandles(now = new Date(), read: typeof bridgeRead = bridgeRead, print: (line: string) => void = console.log): Promise<boolean> {
  const today = etDate(now);
  const from = addDays(today, -90);
  const { symbols, bars: stored } = readStored(from);
  const day = lastFinishedDay(now);
  const { start, end } = session(day);
  const some = symbols.slice(0, 10);
  const longFrom = addDays(today, -5 * 365 + 5);
  print(`Asking Robinhood for ${symbols.length} stocks. Nothing is saved.\n`);

  const usage: CliUsage[] = [];
  /** One run per request, so a refused one names itself and each cost is known. */
  const ask = async (what: string, call: BridgeCall, judge: (response: unknown) => Finding[]): Promise<Finding[]> => {
    let run: CliUsage | undefined;
    let findings: Finding[];
    try {
      const { results } = await read([call], { onUsage: (u) => { run = u; usage.push(u); } });
      findings = judge(results[0].response);
    } catch (error) {
      findings = [{ ok: false, text: `${what}: ${error instanceof Error ? error.message : "failed"}` }];
    }
    const t = run?.tokens;
    for (const f of findings) print(`${f.ok ? "OK      " : "PROBLEM "}${f.text}`);
    print(`        tokens: ${t ? compactTokens(t.input + t.cacheWrite + t.cacheRead + t.output) : "not reported"}`);
    return findings;
  };

  const findings = [
    ...await ask("Daily candles", dailyBarsCall(symbols, from), (r) => {
      const bars = parseDailyBars(r);
      return [coverage("Daily candles", symbols, bars.map((b) => b.symbol)), matchesStored(bars, stored)];
    }),
    ...await ask("15-minute candles", quarterHourCall(symbols, start, end), (r) => {
      const candles = parseCandles(r, "15minute");
      return [coverage("15-minute candles", symbols, candles.map((c) => c.symbol)), ...fullDay(candles, symbols, day)];
    }),
    ...await ask("Five years of daily candles", dailyBarsCall(some, longFrom), (r) => [longHistory(parseDailyBars(r), some, longFrom)]),
    ...await ask("An unknown ticker in the list", dailyBarsCall(["SPY", UNKNOWN], from), (r) => [survivesUnknown(parseDailyBars(r).map((b) => b.symbol), "SPY")]),
  ];
  for (let i = 0; i < symbols.length; i += QUOTE_BATCH) {
    const batch = symbols.slice(i, i + QUOTE_BATCH);
    findings.push(...await ask("Quotes", quotesCall(batch), (r) => {
      const quotes = parseQuotes(r);
      return [coverage("Quotes", batch, quotes.map((q) => q.symbol)), quotesFinding(quotes)];
    }));
  }

  const plan = usage.at(-1)?.plan ?? [];
  const limits: Finding = plan.length === 2
    ? { ok: true, text: `Plan usage: 5-hour ${plan[0].usedPct}%, weekly ${plan[1].usedPct}%` }
    : { ok: false, text: `Plan usage: ${plan.length} of 2 limits reported` };
  print(`${limits.ok ? "OK      " : "PROBLEM "}${limits.text}`);
  findings.push(limits);

  const problems = findings.filter((f) => !f.ok).length;
  print(problems === 0 ? "\nEverything matches." : `\n${problems} ${problems === 1 ? "problem" : "problems"}. Dawn uses these requests, so its prices may be wrong or missing until this is fixed.`);
  return problems === 0;
}
