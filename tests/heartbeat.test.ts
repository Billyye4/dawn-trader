import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { health } from "@/lib/dashboard/today";
import {
  STALE_AFTER_MS, STUCK_AFTER_MS, heartbeatFileFor, lastBeat, readHeartbeat, workerCheck, workerState, writeHeartbeat, type Heartbeat,
} from "@/lib/worker/heartbeat";
import { testDb } from "./helpers/db";

const NOW = new Date("2026-12-19T15:00:00Z");
const iso = (msBefore: number) => new Date(NOW.getTime() - msBefore).toISOString();
const MIN = 60_000;
const beat = (over: Partial<Heartbeat> = {}): Heartbeat => ({
  pid: 4242, startedAt: iso(60 * MIN), at: iso(30_000), tickStartedAt: null, stoppedAt: null, ...over,
});

const dir = mkdtempSync(path.join(tmpdir(), "dawn-heartbeat-"));
const { db, close } = testDb();
afterAll(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("heartbeatFileFor", () => {
  it("sits next to the database file, for absolute and relative URLs", () => {
    expect(heartbeatFileFor("file:C:/somewhere/Dawn/dawn.db")).toBe(`${path.resolve("C:/somewhere/Dawn/dawn.db")}.heartbeat`);
    expect(heartbeatFileFor("file:./data/demo.db")).toBe(`${path.resolve("data/demo.db")}.heartbeat`);
  });

  it("ignores URL options", () => {
    expect(heartbeatFileFor("file:./x.db?connection_limit=1")).toBe(`${path.resolve("x.db")}.heartbeat`);
  });

  it("has none for in-memory, empty or non-file databases", () => {
    expect(heartbeatFileFor("file::memory:")).toBeNull();
    expect(heartbeatFileFor("file:")).toBeNull();
    expect(heartbeatFileFor("postgres://localhost/x")).toBeNull();
  });

  it("gives a demo database its own file, so it never shows the real worker", () => {
    expect(heartbeatFileFor("file:./data/demo.db")).not.toBe(heartbeatFileFor("file:./data/dawn.db"));
  });
});

describe("reading and writing", () => {
  it("round-trips, and leaves no temporary file behind", () => {
    const file = path.join(dir, "a.db.heartbeat");
    writeHeartbeat(file, beat());
    expect(readHeartbeat(file)).toEqual(beat());
    writeHeartbeat(file, beat({ tickStartedAt: iso(MIN) }));
    expect(readHeartbeat(file)?.tickStartedAt).toBe(iso(MIN));
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("reads an older file without stoppedAt as not stopped", () => {
    const file = path.join(dir, "old.db.heartbeat");
    const old: Partial<Heartbeat> = beat();
    delete old.stoppedAt;
    writeFileSync(file, JSON.stringify(old));
    expect(readHeartbeat(file)?.stoppedAt).toBeNull();
  });

  it("returns null for a missing, empty, broken or wrongly shaped file", () => {
    expect(readHeartbeat(null)).toBeNull();
    expect(readHeartbeat(path.join(dir, "missing.heartbeat"))).toBeNull();
    for (const [name, text] of [
      ["empty", ""],
      ["broken", "{\"pid\": 1,"],
      ["array", "[]"],
      ["bad-pid", JSON.stringify(beat({ pid: -1 }))],
      ["bad-date", JSON.stringify({ ...beat(), at: "yesterday" })],
    ]) {
      const file = path.join(dir, `${name}.heartbeat`);
      writeFileSync(file, text);
      expect(readHeartbeat(file), name).toBeNull();
    }
  });

  it("holds times and a process id only", () => {
    expect(Object.keys(beat()).sort()).toEqual(["at", "pid", "startedAt", "stoppedAt", "tickStartedAt"]);
  });
});

describe("workerState", () => {
  it("is never without a heartbeat", () => {
    expect(workerState(null, NOW)).toEqual({ state: "never" });
  });

  it("is running while the heartbeat is fresh, up to the limit", () => {
    expect(workerState(beat(), NOW).state).toBe("running");
    expect(workerState(beat({ at: iso(STALE_AFTER_MS) }), NOW).state).toBe("running");
    expect(workerState(beat(), NOW)).toMatchObject({ since: new Date(iso(60 * MIN)) });
  });

  it("is gone once the heartbeat is older than the limit and it wasn't stopped", () => {
    const w = workerState(beat({ at: iso(STALE_AFTER_MS + 1) }), NOW);
    expect(w).toEqual({ state: "gone", at: new Date(iso(STALE_AFTER_MS + 1)) });
  });

  it("is stopped when it stopped cleanly, however old", () => {
    expect(workerState(beat({ stoppedAt: iso(5 * MIN), at: iso(5 * MIN) }), NOW)).toEqual({ state: "stopped", at: new Date(iso(5 * MIN)) });
    expect(workerState(beat({ stoppedAt: iso(3 * 24 * 60 * MIN), at: iso(3 * 24 * 60 * MIN) }), NOW).state).toBe("stopped");
  });

  it("is stuck when one tick runs past the limit while the heartbeat is fresh", () => {
    expect(workerState(beat({ tickStartedAt: iso(STUCK_AFTER_MS) }), NOW).state).toBe("running");
    const w = workerState(beat({ tickStartedAt: iso(STUCK_AFTER_MS + 1) }), NOW);
    expect(w.state).toBe("stuck");
  });

  it("calls it gone, not stuck, when the heartbeat itself is stale", () => {
    expect(workerState(beat({ at: iso(10 * MIN), tickStartedAt: iso(60 * MIN) }), NOW).state).toBe("gone");
  });
});

describe("workerCheck", () => {
  it("is fine only while running", () => {
    expect(workerCheck(workerState(beat(), NOW), NOW)).toMatchObject({ name: "Worker", ok: true, text: "Running." });
    for (const w of [
      workerState(null, NOW),
      workerState(beat({ stoppedAt: iso(MIN) }), NOW),
      workerState(beat({ at: iso(10 * MIN) }), NOW),
      workerState(beat({ tickStartedAt: iso(45 * MIN) }), NOW),
    ]) {
      expect(workerCheck(w, NOW).ok, w.state).toBe(false);
      expect(workerCheck(w, NOW).text, w.state).toMatch(/npm\.cmd run worker:task -- -Start|log/);
    }
  });

  it("says how long a stuck job has run, and when it was last seen", () => {
    const c = workerCheck(workerState(beat({ tickStartedAt: iso(45 * MIN) }), NOW), NOW);
    expect(c.text).toBe("One job has been running for 45 minutes. Check the worker's log.");
    expect(c.at).toEqual(new Date(iso(30_000)));
    expect(workerCheck({ state: "never" }, NOW).at).toBeNull();
  });

  it("only a stop someone asked for counts as one, so an error that ended the worker isn't taken for your choice", () => {
    expect(lastBeat(true, NOW)).toEqual({ tickStartedAt: null, stoppedAt: NOW.toISOString() });
    expect(lastBeat(false, NOW)).toEqual({ tickStartedAt: null, stoppedAt: null });
    const after = new Date(NOW.getTime() + 10 * MIN);
    expect(workerState({ ...beat(), ...lastBeat(true, NOW) }, after).state).toBe("stopped");
    expect(workerState({ ...beat(), ...lastBeat(false, NOW) }, after).state).toBe("gone");
  });

  it("the worker marks a stop as asked for only after its loop ended by itself", () => {
    const source = readFileSync("worker/index.ts", "utf8");
    const [before, rest] = source.split("    asked = true;\n  } finally {");
    expect(rest).toContain("Object.assign(beat, lastBeat(asked, new Date()));");
    expect(before).toContain("let asked = false;");
    expect(source.match(/asked = true/g)).toHaveLength(1);
  });

  it("tells a clean stop from a crash", () => {
    expect(workerCheck(workerState(beat({ stoppedAt: iso(MIN) }), NOW), NOW).text).toMatch(/^Stopped\./);
    expect(workerCheck(workerState(beat({ at: iso(10 * MIN) }), NOW), NOW).text).toMatch(/without being stopped/);
  });
});

describe("Today's health panel", () => {
  it("puts the Worker line first when given one", async () => {
    const h = await health(db, NOW, workerState(beat(), NOW));
    expect(h.checks[0]).toMatchObject({ name: "Worker", ok: true });
  });

  it("needs a look when the worker is gone, even if everything else is fine", async () => {
    const h = await health(db, NOW, workerState(beat({ at: iso(10 * MIN) }), NOW));
    expect(h.ok).toBe(false);
    expect(h.checks[0]).toMatchObject({ name: "Worker", ok: false });
  });

  it("has no Worker line when not given one", async () => {
    expect((await health(db, NOW)).checks.map((c) => c.name)).not.toContain("Worker");
  });
});
