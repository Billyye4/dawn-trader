import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { coverage, fullDay, lastFinishedDay, longHistory, matchesStored, quotesFinding, survivesUnknown } from "@/lib/broker/candle-check";
import { session } from "@/lib/worker/schedule";
import { type BridgeCall, type bridgeRead } from "@/lib/broker/cli-bridge";
import { dailyBarsCall, quarterHourCall, quotesCall } from "@/lib/broker/requests";
import { parseCandles, parseDailyBars, wasCutShort } from "@/lib/broker/robinhood";
import { checkCandles } from "../scripts/candles-check";
import { testDb } from "./helpers/db";

// The check behind `npm run probe:robinhood -- --candles`. Everything is made up.

const wrap = (data: unknown) => JSON.stringify({ data, guide: "advice" });
const raw = (begins_at: string, price = 100, over: object = {}) =>
  ({ begins_at, open_price: String(price), high_price: String(price + 2), low_price: String(price - 2), close_price: String(price + 1), volume: 10, ...over });
const day = (symbol: string, date: string, close = 101) => ({ symbol, ts: new Date(`${date}T00:00:00Z`), open: 100, high: 102, low: 98, close });
/** Every 15 minutes of a session. */
const quarters = (date: string) => {
  const { start, candles } = session(date);
  return Array.from({ length: candles }, (_, i) => new Date(start.getTime() + i * 15 * 60_000));
};

describe("the new-style requests", () => {
  it("ask for a list of stocks and a start time, exactly", () => {
    expect(dailyBarsCall(["AAA", "BBB"], "2026-09-24")).toEqual({ tool: "get_equity_historicals", input: { symbols: ["AAA", "BBB"], interval: "day", start_time: "2026-09-24" } });
    const { start, end } = session("2026-12-23");
    expect(quarterHourCall(["AAA"], start, end)).toEqual({ tool: "get_equity_historicals", input: {
      symbols: ["AAA"], interval: "15minute", start_time: "2026-12-23T14:30:00.000Z", end_time: "2026-12-23T21:00:00.000Z", bounds: "regular",
    } });
    expect(quotesCall(["AAA", "BBB"])).toEqual({ tool: "get_equity_quotes", input: { symbols: ["AAA", "BBB"] } });
  });

  it("are the only way price history and quotes are asked for", () => {
    const provider = readFileSync("src/lib/ingest/robinhood-provider.ts", "utf8");
    expect(provider).toContain('from "@/lib/broker/requests"');
    expect(provider).not.toMatch(/tool: "get_equity_(historicals|quotes)"/);
  });
});

describe("reading candles", () => {
  const answer = (interval: string, bars: object[]) => wrap({ results: [{ symbol: "AAA", interval, bars }] });
  it("reads 15-minute candles and skips gap fillers", () => {
    const candles = parseCandles(answer("15minute", [raw("2026-12-23T14:30:00Z"), raw("2026-12-23T14:45:00Z", 100, { interpolated: true })]), "15minute");
    expect(candles).toEqual([{ symbol: "AAA", ts: new Date("2026-12-23T14:30:00Z"), open: 100, high: 102, low: 98, close: 101, volume: 10 }]);
  });
  it("refuses one length in place of another", () => {
    expect(() => parseCandles(answer("hour", [raw("2026-12-23T14:30:00Z")]), "15minute")).toThrow('asked for 15minute bars, got "hour"');
    expect(() => parseDailyBars(answer("15minute", [raw("2026-12-23T14:30:00Z")]))).toThrow('asked for daily bars, got "15minute"');
    expect(parseDailyBars(answer("day", [raw("2026-12-22T00:00:00Z")]))[0].interval).toBe("day");
  });
});

describe("judging the answers", () => {
  it("names missing stocks and counts ones nobody asked for", () => {
    expect(coverage("X", ["AAA", "BBB"], ["AAA", "BBB", "AAA"])).toEqual({ ok: true, text: "X: all 2 stocks came back" });
    expect(coverage("X", ["AAA", "BBB"], ["AAA", "CCC"])).toEqual({ ok: false, text: "X: missing BBB; 1 that weren't asked for" });
    expect(coverage("X", ["A", "B", "C", "D", "E", "F", "G"], []).text).toBe("X: missing A, B, C, D, E and 2 more");
  });

  it("compares daily candles with the stored ones by day", () => {
    const stored = [day("AAA", "2026-12-21"), day("AAA", "2026-12-22")];
    expect(matchesStored([day("AAA", "2026-12-22"), day("AAA", "2026-12-23")], stored)).toEqual({ ok: true, text: "Daily candles: 1 compared with the stored ones, all equal" });
    expect(matchesStored([day("AAA", "2026-12-22", 101.005)], stored).ok).toBe(true); // a rounding difference
    expect(matchesStored([day("AAA", "2026-12-21"), day("AAA", "2026-12-22", 101.5)], stored)).toEqual({ ok: false, text: "Daily candles: 1 of 2 differ from the stored ones: AAA 2026-12-22" });
    for (const field of ["open", "high", "low"] as const) expect(matchesStored([{ ...day("AAA", "2026-12-22"), [field]: 90 }], stored).ok).toBe(false);
    expect(matchesStored([day("BBB", "2026-12-22")], stored).ok).toBe(false); // nothing compared isn't a pass
  });

  it.each([
    ["2026-12-24T03:50:00Z", "2026-12-23"], // Wednesday night
    ["2026-12-23T20:59:00Z", "2026-12-22"], // a minute before the close
    ["2026-12-23T21:00:00Z", "2026-12-23"],
    ["2026-12-24T18:00:00Z", "2026-12-24"], // closes at 1 PM on Christmas Eve
    ["2026-12-28T13:00:00Z", "2026-12-24"], // Monday morning, after Christmas and a weekend
  ])("at %s the last finished day is %s", (now, expected) => expect(lastFinishedDay(new Date(now))).toBe(expected));

  it("knows how many candles a day has, through early closes and clock changes", () => {
    expect(session("2026-12-23").candles).toBe(26);
    expect(session("2026-12-24").candles).toBe(14);
    expect(session("2026-07-01").start.toISOString()).toBe("2026-07-01T13:30:00.000Z");
  });

  it("wants a full day inside regular hours for every stock", () => {
    const full = quarters("2026-12-23").map((ts) => ({ symbol: "AAA", ts }));
    expect(fullDay(full, ["AAA"], "2026-12-23").every((f) => f.ok)).toBe(true);
    expect(fullDay([...full, full[0]].slice(1), ["AAA"], "2026-12-23").every((f) => f.ok)).toBe(true);
    expect(fullDay([...full.slice(1), full[1]], ["AAA"], "2026-12-23")[1]).toMatchObject({ ok: false }); // a repeat doesn't stand in for a missing one
    expect(fullDay(full, ["AAA", "BBB"], "2026-12-23")[1].text).toContain("1 stocks don't have the expected 26: BBB");
    for (const ts of [new Date("2026-12-23T14:15:00Z"), new Date("2026-12-23T21:00:00Z"), new Date("2026-12-23T15:05:00Z")]) {
      expect(fullDay([...full, { symbol: "AAA", ts }], ["AAA"], "2026-12-23")[0].ok).toBe(false);
    }
  });

  it("checks that long history came back whole", () => {
    const bars = [day("AAA", "2021-12-29"), day("BBB", "2024-01-02")];
    expect(longHistory(bars, ["AAA", "BBB"], "2021-12-28")).toEqual({ ok: true, text: "Five years of daily candles: 1 of 2 stocks reach back to 2021-12-28" });
    expect(longHistory(bars.slice(1), ["BBB"], "2021-12-28").ok).toBe(false);
    expect(wasCutShort({ data: { results: [{ next_end_time: "2024-01-01T00:00:00Z" }] } })).toBe(true);
    expect(wasCutShort({ data: { results: [{ next_end_time: null }], next_end_time: "" } })).toBe(false);
  });

  it("refuses daily candles that were cut short", () => {
    const cut = (next_end_time: string | null) => wrap({ results: [{ symbol: "AAA", interval: "day", next_end_time, bars: [raw("2026-12-22T00:00:00Z")] }] });
    expect(() => parseDailyBars(cut("2024-01-01T00:00:00Z"))).toThrow("cut short");
    expect(parseDailyBars(cut(null))).toHaveLength(1);
    // One cut stock among whole ones is enough.
    const whole = { symbol: "BBB", interval: "day", next_end_time: null, bars: [raw("2026-12-22T00:00:00Z")] };
    expect(() => parseDailyBars(wrap({ results: [whole, { ...whole, symbol: "AAA", next_end_time: "2024-01-01T00:00:00Z" }] }))).toThrow("cut short");
  });

  it("notices when an unknown ticker costs the others their prices", () => {
    expect(survivesUnknown(["SPY"], "SPY").ok).toBe(true);
    expect(survivesUnknown([], "SPY").ok).toBe(false);
  });

  it("notices a quote without its previous close", () => {
    const q = { symbol: "AAA", ts: new Date(), last: 1, bid: null, ask: null };
    expect(quotesFinding([{ ...q, previousClose: 1 }]).ok).toBe(true);
    expect(quotesFinding([{ ...q, previousClose: null }]).text).toContain("AAA");
  });
});

describe("the whole check, against a made-up Robinhood", () => {
  const NOW = new Date("2026-12-24T03:50:00Z");
  const { db, file, close } = testDb();
  const symbols = Array.from({ length: 21 }, (_, i) => `S${String(i).padStart(2, "0")}`);
  beforeAll(async () => {
    await db.symbol.createMany({ data: [...symbols.map((symbol) => ({ symbol })), { symbol: "SPY", onWatchlist: false }, { symbol: "OLD", onWatchlist: false }] });
    await db.bar.createMany({ data: [...symbols, "SPY"].map((symbol) => ({ ...day(symbol, "2026-12-22"), interval: "day", volume: 10, fetchedAt: NOW })) });
  });
  afterAll(close);
  beforeEach(() => vi.stubEnv("DATABASE_URL", `file:${file}`));
  afterEach(() => vi.unstubAllEnvs());

  const answer = ({ tool, input }: BridgeCall) => {
    const asked = input.symbols as string[];
    if (tool === "get_equity_quotes") return wrap({ results: asked.map((symbol) => ({ symbol, quote: { symbol, last_trade_price: "77.25", venue_last_trade_time: "2026-12-23T20:59:00Z", previous_close: "76.5", has_traded: true, state: "active" } })) });
    const times = input.interval === "15minute" ? quarters("2026-12-23").map((d) => d.toISOString())
      : input.start_time === "2026-09-24" ? ["2026-12-22T00:00:00Z"] : [`${input.start_time}T00:00:00Z`];
    return wrap({ results: asked.map((symbol) => ({ symbol, interval: input.interval, bars: times.map((t) => raw(t)) })) });
  };
  async function run(change: (call: BridgeCall) => string = answer, windows = 2) {
    const calls: BridgeCall[] = [];
    const lines: string[] = [];
    const read = (async (batch: BridgeCall[], options: { onUsage?: (u: unknown) => void }) => {
      calls.push(...batch);
      const at = { resetsAt: NOW, readAt: NOW };
      options.onUsage?.({ tokens: { input: 1, cacheWrite: 2000, cacheRead: 0, output: 99 }, plan: [{ window: "five_hour", usedPct: 8, ...at }, { window: "seven_day", usedPct: 32, ...at }].slice(0, windows) });
      return { results: batch.map((c) => ({ ...c, response: change(c) })), costUsd: 0.001 };
    }) as typeof bridgeRead;
    const ok = await checkCandles(NOW, read, (l) => lines.push(l));
    return { ok, calls, text: lines.join("\n") };
  }

  it("passes when everything matches, one request per run, for the watched stocks and SPY", async () => {
    const { ok, calls, text } = await run();
    expect(text).toContain("Everything matches.");
    expect(ok).toBe(true);
    expect(calls.map((c) => (c.input.symbols as string[]).length)).toEqual([22, 22, 10, 2, 20, 2]);
    expect(calls[0].input.symbols).toEqual([...symbols, "SPY"]);
    expect(text).toContain("Plan usage: 5-hour 8%, weekly 32%");
    expect(text).toContain("tokens: 2k");
  });

  it("prints no price", async () => {
    const { text } = await run((c) => answer(c).replaceAll('"100"', '"123.45"'));
    expect(text).toContain("differ");
    expect(text).not.toMatch(/123\.45|77\.25|76\.5|\$/);
  });

  it("carries on after a refused request, and says which it was", async () => {
    const { ok, calls, text } = await run((c) => { if (c.input.interval === "15minute") throw new Error("No result for: get_equity_historicals"); return answer(c); });
    expect(ok).toBe(false);
    expect(calls).toHaveLength(6);
    expect(text).toContain("PROBLEM 15-minute candles: No result for: get_equity_historicals");
    expect(text).toContain("1 problem. Dawn uses these requests");
  });

  it("fails when Claude stops reporting a limit", async () => {
    const { ok, text } = await run(answer, 1);
    expect(ok).toBe(false);
    expect(text).toContain("Plan usage: 1 of 2 limits reported");
  });

  it("changes nothing in the database, and stops without one", async () => {
    const before = readFileSync(file);
    await run();
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readFileSync("scripts/candles-check.ts", "utf8")).toContain("{ readOnly: true }");
    vi.stubEnv("DATABASE_URL", "");
    await expect(run()).rejects.toThrow("DATABASE_URL isn't set");
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-check-test-"));
    vi.stubEnv("DATABASE_URL", `file:${path.join(dir, "missing.db")}`);
    await expect(run()).rejects.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });
});
