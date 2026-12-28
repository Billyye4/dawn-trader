// scripts/worker-check.ps1: what it makes of each state of the worker, and what
// it tells you. Starting the worker is in worker-check-start.test.ts.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readHeartbeat, STALE_AFTER_MS, STUCK_AFTER_MS, workerState } from "@/lib/worker/heartbeat";
import { checkFolder, HOUR, MINUTE } from "./helpers/worker-check";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const SCRIPT = readFileSync("scripts/worker-check.ps1", "utf8");

describe.skipIf(process.platform !== "win32")("what the check makes of the worker", () => {
  let box: ReturnType<typeof checkFolder>;
  beforeEach(() => { box = checkFolder(); });
  afterEach(() => box.clean());
  /** What the pages say about the same file. */
  const page = () => workerState(readHeartbeat(`${box.repo}/data/dawn.db.heartbeat`), new Date()).state;

  it("a running worker: nothing, and it isn't even looked at twice", () => {
    box.beat();
    expect(box.check()).toMatchObject({ code: 0, out: "" });
    box.beat({ at: box.ago(STALE_AFTER_MS - 15_000), tickStartedAt: box.ago(STUCK_AFTER_MS - 60_000) });
    expect(box.check().out).toBe("");
    expect(page()).toBe("running");
    expect([box.waits(), box.alerts(), box.started(), box.log()]).toEqual([0, [], false, ""]);
  });

  it("a PC that just woke up: the second look finds it running", () => {
    box.ended(8 * HOUR);
    box.set("during-wait.ps1", `$b = Get-Content "$global:Repo\\data\\dawn.db.heartbeat" -Raw | ConvertFrom-Json; $b.at = [DateTimeOffset]::UtcNow.ToString("o"); $b | ConvertTo-Json | Set-Content "$global:Repo\\data\\dawn.db.heartbeat" -Encoding ASCII`);
    expect(box.check().code).toBe(0);
    expect([box.waits(), box.alerts(), box.started()]).toEqual([1, [], false]);
  });

  it("a PC that slept during the wait: left for the next check", () => {
    box.ended();
    box.set("during-wait.ps1", "$global:Skew = 90");
    box.check();
    expect([box.waits(), box.alerts(), box.started()]).toEqual([1, [], false]);
  });

  it("one job running too long is stuck: one alert, and it's never started", () => {
    const tickStartedAt = box.ago(STUCK_AFTER_MS + MINUTE);
    box.beat({ tickStartedAt });
    expect(page()).toBe("stuck");
    box.check();
    box.beat({ tickStartedAt });
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker looks stuck"]);
    expect(box.started()).toBe(false);
    box.beat({ tickStartedAt: box.ago(STUCK_AFTER_MS + 2 * MINUTE) }); // another job
    box.check();
    expect(box.alerts()).toHaveLength(2);
  });

  it("silent but still there is frozen, not ended, so a second one isn't started", async () => {
    const { pid, startedAt } = await box.idle();
    box.beat({ pid, startedAt, at: box.ago(10 * MINUTE) });
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker looks stuck"]);
    expect(box.started()).toBe(false);
  });

  it("another program that got the same process number later doesn't count as the worker", async () => {
    const { pid } = await box.idle();
    box.beat({ pid, startedAt: box.ago(5 * HOUR), at: box.ago(10 * MINUTE) });
    box.check();
    expect(box.started()).toBe(true);
  });

  it("stopped by you: never started, and one reminder after 4 hours", () => {
    const stop = (ms: number) => box.beat({ at: box.ago(ms), stoppedAt: box.ago(ms) });
    stop(4 * HOUR - MINUTE);
    expect(page()).toBe("stopped");
    box.check();
    expect(box.alerts()).toEqual([]);
    const late = { at: box.ago(4 * HOUR + MINUTE), stoppedAt: box.ago(4 * HOUR + MINUTE) };
    box.beat(late);
    box.check();
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker is still off"]);
    expect([box.started(), box.waits()]).toEqual([false, 0]);
  });

  it.each([["missing", null], ["empty", ""], ["broken", '{"pid": 1,'], ["without a time", '{"pid":5,"startedAt":"2026-12-01T00:00:00Z","at":"yesterday"}'], ["without a process", '{"pid":-1,"startedAt":"2026-12-01T00:00:00Z","at":"2026-12-01T00:00:00Z"}']])("a file that's %s: one alert, and nothing is started", (_, text) => {
    if (text !== null) box.beatText(text);
    expect(page()).toBe("never");
    box.check();
    if (text === "") box.check();
    expect(box.alerts()).toEqual(["Dawn: is the worker on?"]);
    expect(box.started()).toBe(false);
  });

  it("an outage after it was back is a new one", () => {
    box.check(); // no file
    box.beat();
    box.check();
    expect(box.memory().told).toBe("");
    box.beatText("{");
    box.check();
    expect(box.alerts()).toHaveLength(2);
  });

  it("an alert Windows didn't show is tried again, 3 times in all", () => {
    box.file("scripts/alerts-off");
    box.check();
    expect(box.memory()).toMatchObject({ unsent: "unreadable", tries: 1 });
    box.drop("scripts/alerts-off");
    box.check();
    expect(box.alerts()).toHaveLength(1);
    box.check();
    expect([box.alerts().length, box.refused().length]).toEqual([1, 1]);
    // Never shown: it gives up, and says so in its log.
    box.remember({ told: "unreadable", unsent: "unreadable", tries: 2 });
    box.file("scripts/alerts-off");
    box.check();
    box.check();
    expect(box.refused()).toHaveLength(2);
    expect(box.memory().unsent).toBe("");
    expect(box.log()).toContain("alert unreadable: not shown, off");
  });

  it("a new alert gets its own 3 tries", () => {
    box.file("scripts/alerts-off");
    box.remember({ told: "an older outage", unsent: "off", tries: 1 });
    box.check();
    expect(box.memory()).toMatchObject({ told: "unreadable", unsent: "unreadable", tries: 1 });
  });

  it("bad news that wasn't shown is dropped once the worker is on, but good news isn't", () => {
    box.beat();
    box.remember({ told: "x", unsent: "off", tries: 1 });
    box.check();
    expect([box.alerts(), box.memory().unsent]).toEqual([[], ""]);
    box.remember({ told: "x", unsent: "back", tries: 1 });
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker is back"]);
  });

  it.each(["{", "[]", '{"unsent":"made-up"}', '{"starts":["never"]}'])("a broken memory file %s starts over", (text) => {
    box.memoryText(text);
    box.check();
    expect(box.alerts()).toEqual(["Dawn: is the worker on?"]);
    expect(box.memory()).toMatchObject({ told: "unreadable", unsent: "" });
  });
});

describe("the check's script", () => {
  it("uses the same limits as Dawn's pages", () => {
    expect(SCRIPT).toMatch(new RegExp(`\\$StaleMinutes = ${STALE_AFTER_MS / MINUTE} `));
    expect(SCRIPT).toMatch(new RegExp(`\\$StuckMinutes = ${STUCK_AFTER_MS / MINUTE} `));
  });
  it("shows fixed texts, with no numbers or anything about your account", () => {
    const texts = [...SCRIPT.split("$Texts = @{")[1].split("\n}")[0].matchAll(/= @\("([^"]+)", "([^"]+)"\)/g)];
    expect(texts).toHaveLength(7);
    for (const [, title, body] of texts) {
      expect(title).toMatch(/^Dawn: /);
      expect(title + body).not.toMatch(/[\d$]/);
    }
  });
  it("has no default that uses $PSScriptRoot, which Windows PowerShell leaves empty there", () => {
    expect(SCRIPT.split("$ErrorActionPreference = ")[0]).not.toContain("$PSScriptRoot");
  });
});
