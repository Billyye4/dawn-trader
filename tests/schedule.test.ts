import { describe, expect, it } from "vitest";
import { dueJobs, etParts, etToUtc, inRefreshWindow, lastBarCutoff } from "@/lib/worker/schedule";

const at = (iso: string) => new Date(iso);
const never = { bars: null, quotes: null, portfolio: null };

describe("ET clock", () => {
  it("handles both sides of daylight saving", () => {
    // EDT (UTC-4) in summer, EST (UTC-5) in winter.
    expect(etToUtc("2026-07-01", 16 * 60 + 30).toISOString()).toBe("2026-07-01T20:30:00.000Z");
    expect(etToUtc("2026-12-04", 16 * 60 + 30).toISOString()).toBe("2026-12-04T21:30:00.000Z");
  });

  it("reads the ET date, weekday, and time", () => {
    // 02:00 UTC Saturday is still Friday evening in New York.
    expect(etParts(at("2026-12-05T02:00:00Z"))).toEqual({ date: "2026-12-04", weekday: 5, minutes: 21 * 60 });
  });
});

describe("refresh window", () => {
  it("runs Sunday 8 PM ET through Friday 8 PM ET", () => {
    expect(inRefreshWindow(at("2026-12-06T00:59:00Z"))).toBe(false); // Sat 7:59 PM ET
    expect(inRefreshWindow(at("2026-12-07T00:59:00Z"))).toBe(false); // Sun 7:59 PM ET
    expect(inRefreshWindow(at("2026-12-07T01:00:00Z"))).toBe(true); // Sun 8:00 PM ET
    expect(inRefreshWindow(at("2026-12-09T15:00:00Z"))).toBe(true); // Wed 10 AM ET
    expect(inRefreshWindow(at("2026-12-05T00:59:00Z"))).toBe(true); // Fri 7:59 PM ET
    expect(inRefreshWindow(at("2026-12-05T01:00:00Z"))).toBe(false); // Fri 8:00 PM ET
  });
});

describe("bar cutoff", () => {
  it("is today's 4:30 PM ET once it has passed, else the previous weekday's", () => {
    expect(lastBarCutoff(at("2026-12-04T21:31:00Z")).toISOString()).toBe("2026-12-04T21:30:00.000Z"); // Fri
    expect(lastBarCutoff(at("2026-12-04T15:00:00Z")).toISOString()).toBe("2026-12-03T21:30:00.000Z"); // Fri morning → Thu
    expect(lastBarCutoff(at("2026-12-07T15:00:00Z")).toISOString()).toBe("2026-12-04T21:30:00.000Z"); // Mon morning → Fri
  });
});

describe("dueJobs", () => {
  it("runs everything on a fresh install, even on a weekend", () => {
    expect(dueJobs(at("2026-12-05T18:00:00Z"), never)).toEqual(["bars", "quotes", "portfolio"]);
  });

  it("refreshes quotes every 5 minutes and the portfolio every 15 in the window", () => {
    const now = at("2026-12-09T15:00:00Z"); // Wed 10 AM ET
    const last = {
      bars: at("2026-12-08T21:31:00Z"),
      quotes: at("2026-12-09T14:56:00Z"), // 4 min ago
      portfolio: at("2026-12-09T14:45:00Z"), // 15 min ago
    };
    expect(dueJobs(now, last)).toEqual(["portfolio"]);
    expect(dueJobs(at("2026-12-09T15:01:00Z"), last)).toEqual(["quotes", "portfolio"]);
  });

  it("fetches bars once after the close, not again until the next close", () => {
    const last = { bars: at("2026-12-04T21:35:00Z"), quotes: at("2026-12-04T21:35:00Z"), portfolio: at("2026-12-04T21:35:00Z") };
    expect(dueJobs(at("2026-12-05T18:00:00Z"), last)).toEqual([]); // Saturday: nothing
    expect(dueJobs(at("2026-12-08T21:31:00Z"), { ...last, quotes: at("2026-12-08T21:30:00Z"), portfolio: at("2026-12-08T21:30:00Z") })).toEqual(["bars"]);
  });
});

describe("off-hours refresh", () => {
  it("refreshes less often outside regular hours", async () => {
    const { inRegularHours } = await import("@/lib/worker/schedule");
    const evening = at("2026-12-09T23:00:00Z"); // Wed 6 PM ET
    expect(inRegularHours(evening)).toBe(false);
    expect(inRegularHours(at("2026-12-09T14:30:00Z"))).toBe(true); // Wed 9:30 AM ET
    expect(inRegularHours(at("2026-12-09T21:00:00Z"))).toBe(false); // Wed 4:00 PM ET

    const recent = (min: number) => new Date(evening.getTime() - min * 60_000);
    const bars = at("2026-12-09T21:31:00Z");
    expect(dueJobs(evening, { bars, quotes: recent(10), portfolio: recent(30) })).toEqual([]);
    expect(dueJobs(evening, { bars, quotes: recent(30), portfolio: recent(60) })).toEqual(["quotes", "portfolio"]);
  });
});
