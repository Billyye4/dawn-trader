import { describe, expect, it } from "vitest";
import { CROSS_CHECK, runCrossCheck, verdict } from "@/lib/research/crosscheck";
import { formatReport } from "@/lib/research/format";
import { EXAMINED, LEARN, TEST, UNIVERSE, UNIVERSE_VERSION } from "@/lib/research/universe";
import { symbolSchema } from "@/lib/ingest/types";
import { walk } from "./helpers/bars";

describe("the research list", () => {
  it("is 50 valid, distinct symbols, frozen", () => {
    expect(UNIVERSE_VERSION).toBe("universe-v1");
    expect(UNIVERSE).toHaveLength(50);
    expect(new Set(UNIVERSE).size).toBe(50);
    for (const s of UNIVERSE) expect(symbolSchema.safeParse(s).success).toBe(true);
    expect(Object.isFrozen(UNIVERSE)).toBe(true);
  });

  it("leaves out every symbol already examined", () => {
    for (const s of EXAMINED) expect(UNIVERSE).not.toContain(s);
  });

  it("splits into two disjoint halves of 25 that cover the list, by rank", () => {
    expect(LEARN).toHaveLength(25);
    expect(TEST).toHaveLength(25);
    expect(LEARN.filter((s) => TEST.includes(s))).toEqual([]);
    expect([...LEARN, ...TEST].sort()).toEqual([...UNIVERSE].sort());
    expect(LEARN.slice(0, 3)).toEqual([UNIVERSE[0], UNIVERSE[2], UNIVERSE[4]]);
    expect(TEST.slice(0, 3)).toEqual([UNIVERSE[1], UNIVERSE[3], UNIVERSE[5]]);
  });
});

describe("verdict", () => {
  const cases: [number | null, number | null, number | null, number | null, string][] = [
    // low, mean, baseline cut, excess -> label
    [0.1, 1, 0.5, 0.2, "edge shown"],
    [-0.1, 1, 0.5, 0.2, "no edge shown"],
    [0.1, 0.4, 0.5, 0.2, "no edge shown"],
    [0.1, 1, 0.5, -0.2, "no edge shown"],
    [-0.1, 0.4, 0.5, 0.2, "no edge shown"],
    [-0.1, 1, 0.5, -0.2, "no edge shown"],
    [0.1, 0.4, 0.5, -0.2, "no edge shown"],
    [-0.1, 0.4, 0.5, -0.2, "no edge shown"],
  ];
  it.each(cases)("low %s, mean %s, baseline %s, excess %s: %s", (low, mean, cut, excess, label) => {
    expect(verdict({ low, mean }, cut, excess).label).toBe(label);
  });

  it("needs each number to strictly clear its bar", () => {
    expect(verdict({ low: 0, mean: 1 }, 0.5, 0.2).lowerBoundAboveZero).toBe(false);
    expect(verdict({ low: 0.1, mean: 0.5 }, 0.5, 0.2).beatsBaseline).toBe(false);
    expect(verdict({ low: 0.1, mean: 1 }, 0.5, 0).beatsSpy).toBe(false);
  });

  it("fails a condition whose number is missing", () => {
    expect(verdict({ low: null, mean: 1 }, 0.5, 0.2)).toMatchObject({ label: "no edge shown", lowerBoundAboveZero: false });
    expect(verdict({ low: 0.1, mean: null }, 0.5, 0.2).beatsBaseline).toBe(false);
    expect(verdict({ low: 0.1, mean: 1 }, null, 0.2).beatsBaseline).toBe(false);
    expect(verdict({ low: 0.1, mean: 1 }, 0.5, null).beatsSpy).toBe(false);
  });
});

describe("runCrossCheck", () => {
  // Made-up prices under real research-list names, so the halves are exercised.
  const [a, b, c] = [LEARN[0], TEST[0], LEARN[1]];
  const series = [
    { symbol: b, bars: walk(2, 600) },
    { symbol: a, bars: walk(1, 600) },
    { symbol: c, bars: walk(3, 600) },
    { symbol: "NEWCO", bars: walk(4, 100) }, // too little history
  ];
  const spy = walk(5, 600, "2021-01-04", 0.015);
  const report = runCrossCheck(series, spy, 20);

  it("uses symbols with enough history, sorted, and reports the rest", () => {
    expect(report.symbols.used).toEqual([a, b, c].sort());
    expect(report.symbols.skipped).toEqual([{ symbol: "NEWCO", bars: 100 }]);
  });

  it("records what was checked", () => {
    expect(report).toMatchObject({ check: CROSS_CHECK.version, ruleSet: "trend-v1", universe: "universe-v1", firstBar: "2021-01-04" });
    expect(report.signalRate).toBeGreaterThan(0);
    expect(report.signalRate).toBeLessThan(1);
  });

  it("adds up: exits sum to the closed trades, halves to the whole, years to the whole", () => {
    const r = report.rule;
    expect(r.n).toBeGreaterThan(20);
    expect(r.targets + r.stops + r.timeExits).toBe(r.n);
    expect(report.halves.learn.n + report.halves.test.n).toBe(r.n);
    expect(report.years.reduce((s, y) => s + y.pooled.n, 0)).toBe(r.n);
    expect(report.years.map((y) => y.year)).toEqual([...report.years.map((y) => y.year)].sort());
  });

  it("keeps a symbol off the list out of both halves", () => {
    const off = runCrossCheck([{ symbol: "ZZZZ", bars: walk(1, 600) }], spy, 5);
    expect(off.rule.n).toBeGreaterThan(0);
    expect(off.halves.learn.n + off.halves.test.n).toBe(0);
  });

  it("runs the requested number of baseline repetitions, with a cut at or above the median", () => {
    expect(report.baseline.repetitions).toBe(20);
    expect(report.baseline.cut!).toBeGreaterThanOrEqual(report.baseline.median!);
    expect(report.baseline.ruleBeatsShare).toBeGreaterThanOrEqual(0);
    expect(report.baseline.ruleBeatsShare).toBeLessThanOrEqual(1);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(runCrossCheck(series, spy, 20))).toBe(JSON.stringify(report));
  });

  it("measures the excess over SPY only on trades with SPY bars", () => {
    expect(report.excess.n).toBeGreaterThan(0);
    expect(report.excess.n).toBeLessThanOrEqual(report.rule.n);
    const noSpy = runCrossCheck(series, [], 5);
    expect(noSpy.excess).toEqual({ n: 0, mean: null });
    expect(noSpy.verdict.beatsSpy).toBe(false);
    expect(noSpy.verdict.label).toBe("no edge shown");
  });

  it("applies the verdict to its own numbers", () => {
    expect(report.verdict).toEqual(verdict(report.rule, report.baseline.cut, report.excess.mean));
  });

  it("handles no usable symbols without inventing a result", () => {
    const empty = runCrossCheck([{ symbol: a, bars: walk(1, 30) }], spy, 5);
    expect(empty.symbols.used).toEqual([]);
    expect(empty.signalRate).toBeNull();
    expect(empty.rule.n).toBe(0);
    expect(empty.baseline).toMatchObject({ repetitions: 0, cut: null });
    expect(empty.verdict.label).toBe("no edge shown");
  });

  it("rejects bad repetitions and invalid bars", () => {
    expect(() => runCrossCheck(series, spy, 0)).toThrow(/Repetitions/);
    expect(() => runCrossCheck(series, spy, 1.5)).toThrow(/Repetitions/);
    const broken = walk(1, 300);
    broken[100] = { ...broken[100], high: broken[100].low - 1 };
    expect(() => runCrossCheck([{ symbol: a, bars: broken }], spy, 2)).toThrow();
  });
});

describe("formatReport", () => {
  const report = runCrossCheck([{ symbol: LEARN[0], bars: walk(1, 600) }, { symbol: "NEWCO", bars: walk(2, 80) }], walk(5, 600), 10);
  const text = formatReport(report);

  it("shows the three conditions and the verdict", () => {
    expect(text).toMatch(/1\. 95% lower bound above 0: +(yes|no)/);
    expect(text).toMatch(/2\. Beats random entries \(p95\): +(yes|no)/);
    expect(text).toMatch(/3\. Beats SPY on average: +(yes|no)/);
    expect(text).toMatch(/Verdict: (EDGE SHOWN|NO EDGE SHOWN)/);
    expect(text).toContain("NEWCO 80");
  });

  it("never prints undefined or NaN, even for an empty report", () => {
    const empty = formatReport(runCrossCheck([], [], 3));
    for (const t of [text, empty]) {
      expect(t).not.toMatch(/undefined|NaN/);
    }
    expect(empty).toContain("n/a");
  });
});
