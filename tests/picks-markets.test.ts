// How often picks with no skill pass by luck, and how often a real edge is
// found, on made-up markets. docs/research/my-picks.md has the full-size run
// (1,000 markets of each kind); these are smaller, on other markets.

import { describe, expect, it } from "vitest";
import { judge } from "@/lib/picks/score";
import { madeUpPicks, type Picker, type Scenario } from "./helpers/pickers";

const passes = (seed: number, markets: number, s: Scenario) =>
  Array.from({ length: markets }, (_, i) => judge(madeUpPicks(seed + i, s), "2028-01-01").verdict).filter((v) => v === "pass").length;
const PICKERS: Picker[] = ["any", "one group", "wildest", "same few"];

describe("on made-up markets", () => {
  it.each(PICKERS)("luck alone rarely passes: %s", (picker) => {
    let passed = 0;
    for (const [k, pace] of [0.2, 0.4, 1.6].entries()) for (const rough of [false, true]) passed += passes(700_000 + k * 10_000 + (rough ? 5_000 : 0), 50, { picker, pace, rough });
    expect(passed).toBeLessThanOrEqual(15); // 5% of 300
  }, 60_000);

  it("a large edge is usually found, and a small one usually isn't", () => {
    const found = (edge: number) => passes(900_000, 80, { picker: "any", pace: 0.4, rough: true, edge });
    expect(found(10)).toBeGreaterThan(50);
    expect(found(2)).toBeLessThan(20);
  }, 60_000);

  it("repeats exactly for the same seed", () => {
    const s: Scenario = { picker: "any", pace: 0.4, rough: true };
    expect(madeUpPicks(5, s)).toEqual(madeUpPicks(5, s));
    expect(madeUpPicks(5, s)).not.toEqual(madeUpPicks(6, s));
  });
});
