// Property tests: instead of a few hand-picked examples, fast-check generates
// hundreds of random inputs and checks that a rule holds for every one. When
// one fails, it shrinks the input to the smallest case that still fails and
// prints it with its seed, so the failure can be replayed exactly.
//
// These cover the code that guards money and privacy, where one missed case
// matters most: the cash reserve, billing dates, ET time conversion, backtest
// fills, and the sensitive check. All inputs are generated; none are real.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { denyRules } from "@/lib/audit/checks";
import { backtest, VALIDATION, type ValidationConfig } from "@/lib/backtest/engine";
import { LOCKED_TOOLS, ORDER_TOOLS, mcpToolName } from "@/lib/broker/tools";
import { checkManagedLock } from "@/lib/broker/managed-lock";
import type { PriceBar } from "@/lib/indicators";
import { billingCycle, reserveStatus } from "@/lib/reserve";
import { screen, type ScreenSignal } from "@/lib/screen/rules";
import { etParts, etToUtc } from "@/lib/worker/schedule";
import * as check from "../scripts/check-sensitive.mjs";

// Any moment from 2000 to 2100, to the second.
const instant = fc.integer({ min: Date.UTC(2000, 0, 1) / 1000, max: Date.UTC(2100, 0, 1) / 1000 }).map((s) => new Date(s * 1000));
const dueDay = fc.integer({ min: 1, max: 31 });
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const days = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

describe("cash reserve (properties)", () => {
  it("never lets trading use the reserve, whatever the cash", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -100_000_000, max: 1_000_000_000 }), // cash in cents, overdrawn included
        fc.integer({ min: 0, max: 10_000_000 }), // reserve in cents
        instant, dueDay, fc.integer({ min: 0, max: 31 }),
        (cashCents, amountCents, now, day, remindDays) => {
          const s = reserveStatus(cashCents / 100, now, { amountCents, dueDay: day, remindDays });
          expect(s.availableCents).toBeGreaterThanOrEqual(0);
          expect(s.shortCents).toBeGreaterThanOrEqual(0);
          // Never both: cash is either above the reserve or short of it.
          expect(s.availableCents === 0 || s.shortCents === 0).toBe(true);
          // What's available plus the reserve is never more than the cash there is.
          if (s.availableCents > 0) expect(s.availableCents + amountCents).toBe(cashCents);
          else expect(s.shortCents).toBe(Math.max(0, amountCents - cashCents));
          // No reserve, no reminder.
          if (amountCents === 0) expect(s.remind).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("billing cycle (properties)", () => {
  it("always runs from the day after the last due date through the next, with today inside", () => {
    fc.assert(
      fc.property(instant, dueDay, (now, day) => {
        const today = etParts(now).date;
        const { start, due, daysLeft } = billingCycle(now, day);
        expect(start <= today && today <= due).toBe(true);
        expect(daysLeft).toBe(days(today, due));
        expect(daysLeft).toBeGreaterThanOrEqual(0);
        expect(daysLeft).toBeLessThanOrEqual(30);
        // The due date is the due day, or the month's last day when the month is shorter.
        const [y, m, d] = due.split("-").map(Number);
        expect(d).toBe(Math.min(day, lastDay(y, m)));
        // A cycle is one month long: 28 to 31 days.
        const length = days(start, due) + 1;
        expect(length).toBeGreaterThanOrEqual(28);
        expect(length).toBeLessThanOrEqual(31);
      }),
      { numRuns: 500 },
    );
  });
});

describe("ET time (properties)", () => {
  it("turns any ET date and minute back into the same ET date and minute, across daylight saving", () => {
    fc.assert(
      fc.property(instant, (d) => {
        const p = etParts(d);
        const back = etParts(etToUtc(p.date, p.minutes));
        expect(back.date).toBe(p.date);
        expect(back.minutes).toBe(p.minutes);
        expect(p.weekday).toBeGreaterThanOrEqual(0);
        expect(p.minutes).toBeLessThan(24 * 60);
      }),
      { numRuns: 500 },
    );
  });
});

// Valid daily bars from a random walk: positive prices, high and low around
// open and close, one bar a day.
const bars = fc
  .array(
    fc.record({
      move: fc.double({ min: -0.15, max: 0.15, noNaN: true }),
      gap: fc.double({ min: -0.1, max: 0.1, noNaN: true }),
      up: fc.double({ min: 0, max: 0.08, noNaN: true }),
      down: fc.double({ min: 0, max: 0.08, noNaN: true }),
    }),
    { minLength: 2, maxLength: 60 },
  )
  .map((steps) => {
    let close = 100;
    return steps.map((s, i): PriceBar => {
      const open = Math.max(1, close * (1 + s.gap));
      close = Math.max(1, open * (1 + s.move));
      const high = Math.max(open, close) * (1 + s.up);
      const low = Math.min(open, close) * (1 - s.down);
      // After validation-v1's cutoff, so the holdout period uses every bar.
      return { ts: new Date(Date.UTC(2026, 0, 2 + i)), open, high, low, close, volume: 1000 };
    });
  });

describe("backtest fills (properties)", () => {
  const cfg: ValidationConfig = { ...VALIDATION, minSamples: 1, minWilsonLow: 0, maxHoldingBars: 5 };
  const atr = (a: number): ScreenSignal => ({ ...screen([]), passed: true, failedRule: null, indicators: { ...screen([]).indicators, atr14: a } });
  const cost = cfg.costBps / 100; // in percent

  it("holds one position at a time, enters the next open, and fills by the documented rules", () => {
    let closed = 0;
    fc.assert(
      fc.property(bars, fc.array(fc.boolean(), { minLength: 60, maxLength: 60 }), fc.double({ min: 0.1, max: 3, noNaN: true }), (series, fire, a) => {
        const r = backtest(series, "holdout", cfg, (prefix) => ({ ...atr(a), passed: fire[prefix.length - 1] }));
        const byDate = new Map(series.map((b, i) => [b.ts.toISOString(), i]));
        let lastExit = -1;
        r.trades.forEach((t, k) => {
          const signal = byDate.get(t.signalAt)!;
          expect(signal).toBeGreaterThan(lastExit); // no overlapping positions
          if (t.outcome === "pending") {
            expect(k).toBe(r.trades.length - 1); // only the last trade can still be open
            return;
          }
          const entry = byDate.get(t.entryAt!)!;
          const exit = byDate.get(t.exitAt!)!;
          expect(entry).toBe(signal + 1);
          expect(t.entry).toBe(series[entry].open);
          expect(exit - signal).toBeLessThanOrEqual(cfg.maxHoldingBars);
          // The fill rules in docs/research/phase-3-validation.md, which only ever
          // err against the rule: never a better price than the day traded at.
          expect(t.exit!).toBeLessThanOrEqual(series[exit].high + 1e-9);
          const raw = (t.exit! / t.entry! - 1) * 100;
          expect(t.netReturnPct!).toBeCloseTo(raw - cost, 9);
          // A stop fills at the stop, or at the open when the price gaps below it:
          // the worse of the two.
          if (t.outcome === "stop") expect(t.exit!).toBeCloseTo(Math.min(series[exit].open, t.stop!), 9);
          // A target fills at the target, even when the price gaps above it.
          if (t.outcome === "target") expect(t.exit!).toBeCloseTo(t.target!, 9);
          // A time exit fills at the close of the last bar it may hold.
          if (t.outcome === "time") {
            expect(t.exit!).toBe(series[exit].close);
            expect(exit - signal).toBe(cfg.maxHoldingBars);
          }
          closed++;
          lastExit = exit;
        });
        expect(r.samples + r.pending).toBe(r.trades.length);
      }),
      { numRuns: 300 },
    );
    // Guard against a vacuous pass: the generated markets must produce plenty of
    // closed trades (about 250 a run), or the rules above checked nothing.
    expect(closed).toBeGreaterThan(150);
  });

  it("fills a stop at the open when the price gaps below it, however far", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.5, max: 5, noNaN: true }), // ATR
        fc.double({ min: 0.0001, max: 0.9, noNaN: true }), // how far below the stop it opens, as a share of the stop
        fc.integer({ min: 1, max: cfg.maxHoldingBars - 1 }), // which day after entry the gap comes
        (a, below, day) => {
          const d = (i: number) => new Date(Date.UTC(2026, 0, 2 + i));
          const flat = (i: number): PriceBar => ({ ts: d(i), open: 100, high: 100, low: 100, close: 100, volume: 1000 });
          const stop = 100 - 2 * a;
          const open = stop * (1 - below);
          const series = [flat(0), ...Array.from({ length: day }, (_, k) => flat(k + 1)),
            { ts: d(day + 1), open, high: open, low: open, close: open, volume: 1000 }];
          const r = backtest(series, "holdout", cfg, (prefix) => ({ ...atr(a), passed: prefix.length === 1 }));
          expect(r.trades).toHaveLength(1);
          const [trade] = r.trades;
          expect(trade.outcome).toBe("stop");
          expect(trade.stop).toBeCloseTo(stop, 9);
          expect(trade.exit).toBe(open); // the worse price, not the stop
          expect(trade.netReturnPct!).toBeCloseTo((open / 100 - 1) * 100 - cost, 9);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("sensitive check (properties)", () => {
  const letters = fc.stringOf(fc.constantFrom(..."abcdefghij XYZ_-=:;\"'"), { maxLength: 40 });
  const alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const token = fc.stringOf(fc.constantFrom(...alnum), { minLength: 36, maxLength: 36 }).map((s) => "ghp_" + s);
  const cents = fc.integer({ min: 1_000, max: 1_000_000_000 });

  it("catches a GitHub token anywhere in a line, and never prints it", () => {
    fc.assert(
      fc.property(letters, token, letters, (before, secret, after) => {
        const found = check.findProblems({ files: [], lines: [{ file: "x.ts", line: 1, text: `${before} ${secret} ${after}` }] });
        expect(found.length).toBeGreaterThan(0);
        expect(JSON.stringify(found)).not.toContain(secret);
      }),
      { numRuns: 300 },
    );
  });

  it("catches a real dollar figure in either spelling, and only that figure", () => {
    fc.assert(
      fc.property(cents, cents, letters, fc.boolean(), (real, other, around, grouped) => {
        const spellings = check.moneySpellings(real / 100);
        const text = `${around} $${grouped ? spellings.at(-1) : spellings[0]} ${around}`;
        const found = check.findProblems({ files: [], lines: [{ file: "x.ts", line: 1, text }], amounts: [real / 100] });
        expect(found.map((p) => p.why)).toContain("a dollar figure from your real portfolio (value hidden)");
        expect(JSON.stringify(found)).not.toContain(spellings[0]);
        // A different figure written the same way isn't mistaken for it.
        fc.pre(other !== real);
        const otherText = `${around} $${check.moneySpellings(other / 100)[0]} ${around}`;
        expect(check.findProblems({ files: [], lines: [{ file: "x.ts", line: 1, text: otherText }], amounts: [real / 100] })).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});

describe("Robinhood lock rules (properties)", () => {
  const locked = LOCKED_TOOLS.map(mcpToolName);
  const orders = ORDER_TOOLS.map(mcpToolName);
  // Half the time a list missing at most one tool: the dangerous case, which a
  // plain random subset almost never produces.
  const nearly = (all: string[]) => fc.oneof(fc.subarray(all), fc.subarray(all, { minLength: all.length - 1 }));

  it("calls a deny list complete only when it denies every locked tool and every order tool", () => {
    fc.assert(
      fc.property(nearly([...locked, ...orders]), fc.array(fc.constantFrom("Bash(rm:*)", "WebFetch", "mcp__other__x")), (subset, extra) => {
        const settings = JSON.stringify({ permissions: { deny: fc.sample(fc.shuffledSubarray([...subset, ...extra], { minLength: subset.length + extra.length }), 1)[0] } });
        const complete = subset.length === locked.length + orders.length;
        expect(denyRules(settings).status).toBe(complete ? "ok" : "fail");
      }),
      { numRuns: 300 },
    );
  });

  it("calls the managed lock current only when it denies every locked tool and none of Dawn's own", () => {
    fc.assert(
      fc.property(nearly(locked), fc.subarray(orders), (deny, blocked) => {
        const result = checkManagedLock(JSON.stringify({ permissions: { deny: [...deny, ...blocked] } }));
        const current = deny.length === locked.length && blocked.length === 0;
        expect(result.state).toBe(current ? "ok" : "outdated");
        if (result.state !== "ok" && result.state !== "outdated") return;
        expect(result.missing).toHaveLength(locked.length - deny.length);
        expect(result.blocksDawn).toHaveLength(blocked.length);
      }),
      { numRuns: 300 },
    );
  });
});
