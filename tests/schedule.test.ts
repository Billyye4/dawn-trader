import { describe, expect, it } from "vitest";
import { dueJobs, dueMaintenance, etParts, etToUtc, inRefreshWindow, lastBarCutoff, lastEarningsCutoff } from "@/lib/worker/schedule";

const at = (iso: string) => new Date(iso);
const never = { bars: null, quotes: null, portfolio: null, earnings: null };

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
  it("falls after each weekday's close and again the next morning", () => {
    expect(lastBarCutoff(at("2026-12-04T21:31:00Z")).toISOString()).toBe("2026-12-04T21:30:00.000Z"); // Fri 4:31 PM → Fri close
    expect(lastBarCutoff(at("2026-12-04T15:00:00Z")).toISOString()).toBe("2026-12-04T13:00:00.000Z"); // Fri 10 AM → Fri 8 AM
    expect(lastBarCutoff(at("2026-12-04T12:00:00Z")).toISOString()).toBe("2026-12-03T21:30:00.000Z"); // Fri 7 AM → Thu close
    expect(lastBarCutoff(at("2026-12-06T15:00:00Z")).toISOString()).toBe("2026-12-05T13:00:00.000Z"); // Sun → Sat 8 AM, after Fri
    expect(lastBarCutoff(at("2026-12-07T15:00:00Z")).toISOString()).toBe("2026-12-05T13:00:00.000Z"); // Mon 10 AM: no Monday-morning run
  });
});

describe("maintenance", () => {
  const backupAt = (iso: string) => ({ backup: at(iso), verify: at(iso) });

  it("backs up once a night after 1 AM ET and checks a backup weekly", () => {
    expect(dueMaintenance(at("2026-12-05T18:00:00Z"), { backup: null, verify: null })).toEqual(["backup", "verify"]);
    // Backed up at 1:05 AM ET today: nothing until 1 AM tomorrow.
    expect(dueMaintenance(at("2026-12-05T23:00:00Z"), backupAt("2026-12-05T06:05:00Z"))).toEqual([]);
    expect(dueMaintenance(at("2026-12-06T05:59:00Z"), backupAt("2026-12-05T06:05:00Z"))).toEqual([]); // 12:59 AM ET
    expect(dueMaintenance(at("2026-12-06T06:00:00Z"), backupAt("2026-12-05T06:05:00Z"))).toEqual(["backup"]); // 1:00 AM ET
    // Machine off overnight: the first run of the day catches up.
    expect(dueMaintenance(at("2026-12-07T14:00:00Z"), { backup: at("2026-12-05T06:05:00Z"), verify: at("2026-12-05T06:06:00Z") })).toEqual(["backup"]);
    expect(dueMaintenance(at("2026-12-12T06:06:00Z"), { backup: at("2026-12-12T06:01:00Z"), verify: at("2026-12-05T06:06:00Z") })).toEqual(["verify"]);
  });
});

describe("dueJobs", () => {
  it("runs everything on a fresh install, even on a weekend", () => {
    expect(dueJobs(at("2026-12-05T18:00:00Z"), never)).toEqual(["bars", "quotes", "portfolio", "earnings"]);
  });

  it("refreshes quotes and the portfolio together every 15 minutes in the window", () => {
    const now = at("2026-12-09T15:00:00Z"); // Wed 10 AM ET
    const last = {
      bars: at("2026-12-09T13:01:00Z"), // this morning's bar run
      quotes: at("2026-12-09T14:46:00Z"), // 14 min ago
      portfolio: at("2026-12-09T14:46:00Z"),
      earnings: at("2026-12-09T12:31:00Z"), // this morning's calendar fetch
    };
    expect(dueJobs(now, last)).toEqual([]);
    expect(dueJobs(at("2026-12-09T15:01:00Z"), last)).toEqual(["quotes", "portfolio"]);
  });

  it("fetches bars after the close and once more the next morning, then waits", () => {
    const fri = { bars: at("2026-12-04T21:35:00Z"), quotes: at("2026-12-04T21:35:00Z"), portfolio: at("2026-12-04T21:35:00Z"), earnings: at("2026-12-04T12:31:00Z") };
    expect(dueJobs(at("2026-12-05T12:00:00Z"), fri)).toEqual([]); // Sat 7 AM: nothing yet
    expect(dueJobs(at("2026-12-05T18:00:00Z"), fri)).toEqual(["bars"]); // Sat 1 PM: the morning-after run
    const sat = { ...fri, bars: at("2026-12-05T18:01:00Z"), earnings: at("2026-12-07T12:31:00Z") };
    expect(dueJobs(at("2026-12-07T15:00:00Z"), { ...sat, quotes: at("2026-12-07T14:58:00Z"), portfolio: at("2026-12-07T14:50:00Z") })).toEqual([]); // Mon 10 AM
    expect(dueJobs(at("2026-12-07T21:31:00Z"), { ...sat, quotes: at("2026-12-07T21:30:00Z"), portfolio: at("2026-12-07T21:30:00Z") })).toEqual(["bars"]); // Mon close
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
    const earnings = at("2026-12-09T12:31:00Z");
    expect(dueJobs(evening, { bars, quotes: recent(30), portfolio: recent(30), earnings })).toEqual([]);
    expect(dueJobs(evening, { bars, quotes: recent(59), portfolio: recent(59), earnings })).toEqual([]);
    expect(dueJobs(evening, { bars, quotes: recent(60), portfolio: recent(60), earnings })).toEqual(["quotes", "portfolio"]);
  });
});

describe("earnings calendar fetch", () => {
  it("is due at 7:30 AM ET each weekday, before the agent's 8:30 run", () => {
    expect(lastEarningsCutoff(at("2026-12-09T12:30:00Z")).toISOString()).toBe("2026-12-09T12:30:00.000Z"); // Wed 7:30 AM ET
    expect(lastEarningsCutoff(at("2026-12-09T12:29:00Z")).toISOString()).toBe("2026-12-08T12:30:00.000Z"); // a minute early: Tuesday's
    // Saturday, Sunday and Monday before 7:30 all fall back to Friday's.
    for (const iso of ["2026-12-05T18:00:00Z", "2026-12-06T18:00:00Z", "2026-12-07T12:00:00Z"]) {
      expect(lastEarningsCutoff(at(iso)).toISOString()).toBe("2026-12-04T12:30:00.000Z");
    }
    // Summer time: 7:30 AM EDT is 11:30 UTC.
    expect(lastEarningsCutoff(at("2026-07-01T12:00:00Z")).toISOString()).toBe("2026-07-01T11:30:00.000Z");
  });

  it("runs once a weekday morning, last in the tick, and not again until the next weekday", () => {
    const done = { bars: at("2026-12-09T13:01:00Z"), quotes: at("2026-12-09T12:29:00Z"), portfolio: at("2026-12-09T12:29:00Z") };
    // Wed 7:31 AM ET, last fetched Tuesday: due.
    expect(dueJobs(at("2026-12-09T12:31:00Z"), { ...done, bars: at("2026-12-09T02:00:00Z"), earnings: at("2026-12-08T12:31:00Z") })).toEqual(["earnings"]);
    // Due with quotes and the portfolio, it comes after them, so those two stay one CLI run.
    expect(dueJobs(at("2026-12-09T13:31:00Z"), { ...done, earnings: at("2026-12-08T12:31:00Z") })).toEqual(["quotes", "portfolio", "earnings"]);
    // Fetched at 7:31: nothing more that day.
    expect(dueJobs(at("2026-12-09T23:00:00Z"), { ...done, quotes: at("2026-12-09T22:30:00Z"), portfolio: at("2026-12-09T22:30:00Z"), bars: at("2026-12-09T21:31:00Z"), earnings: at("2026-12-09T12:31:00Z") })).toEqual([]);
    // Friday's fetch carries the weekend; Monday 7:30 AM ET wants a new one.
    const weekend = { bars: at("2026-12-05T18:01:00Z"), quotes: at("2026-12-05T00:00:00Z"), portfolio: at("2026-12-05T00:00:00Z"), earnings: at("2026-12-04T12:31:00Z") };
    expect(dueJobs(at("2026-12-06T18:00:00Z"), weekend)).toEqual([]); // Sunday afternoon
    expect(dueJobs(at("2026-12-07T12:31:00Z"), { ...weekend, quotes: at("2026-12-07T12:30:00Z"), portfolio: at("2026-12-07T12:30:00Z") })).toEqual(["earnings"]);
  });

  it("is due straight away when it never ran", () => {
    const done = { bars: at("2026-12-09T13:01:00Z"), quotes: at("2026-12-09T14:46:00Z"), portfolio: at("2026-12-09T14:46:00Z") };
    expect(dueJobs(at("2026-12-09T15:00:00Z"), { ...done, earnings: null })).toEqual(["earnings"]);
  });
});
