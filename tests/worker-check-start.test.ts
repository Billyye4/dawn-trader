// scripts/worker-check.ps1 starting the worker again, and when it must not.

import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkFolder, HOUR, MINUTE } from "./helpers/worker-check";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(process.platform !== "win32")("starting the worker again", () => {
  let box: ReturnType<typeof checkFolder>;
  beforeEach(() => { box = checkFolder(); });
  afterEach(() => box.clean());

  it("starts one that ended by itself, tells you, and then leaves it alone", () => {
    box.ended();
    box.worker();
    expect(box.check().code).toBe(0);
    expect(box.alerts()).toEqual(["Dawn: the worker is back"]);
    expect(box.waits()).toBe(1);
    expect(box.memory().starts).toHaveLength(1);
    expect(box.log()).toMatch(/starting it \(1 of 3 today\)[\s\S]*alert back: shown/);
    expect(box.task("").out).toMatch(/^Worker:\s+running/m);
    box.check();
    expect(box.alerts()).toHaveLength(1);
  });

  it("says so each time it can't, stops after 3 tries, and tries again the next day", () => {
    box.ended(); // and no worker to start
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker is off"]);
    expect(box.log()).toContain("it didn't start: ");
    const [first] = box.memory().starts;
    box.remember({ starts: [first, first] });
    box.check();
    expect(box.memory().starts).toHaveLength(3);
    box.set("starts.txt");
    box.check();
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker is off", "Dawn: the worker is off", "Dawn: the worker keeps ending"]);
    expect(box.started()).toBe(false);
    expect(box.memory().starts).toHaveLength(3);
    // Yesterday's tries don't count.
    const yesterday = box.ago(25 * HOUR);
    box.remember({ told: "limit then", starts: [yesterday, yesterday, yesterday] });
    box.worker();
    box.check();
    expect(box.memory().starts).toHaveLength(1);
    expect(box.alerts().at(-1)).toBe("Dawn: the worker is back");
  });

  it("leaves it to the startup script while that's between two crashes, and tells you after 30 minutes", () => {
    box.set("ending"); // its task still runs
    box.ended(29 * MINUTE);
    box.check();
    expect(box.alerts()).toEqual([]);
    const at = box.ago(31 * MINUTE);
    box.beat({ at });
    box.check();
    box.check();
    expect(box.alerts()).toEqual(["Dawn: the worker keeps crashing"]);
    expect(box.started()).toBe(false);
  });

  it("never during an update, whenever that began", () => {
    box.ended();
    box.worker();
    box.file("data/update.lock", String(process.pid));
    box.check();
    expect([box.waits(), box.started(), box.alerts()]).toEqual([0, false, []]);
    box.drop("data/update.lock");
    box.set("during-wait.ps1", `Set-Content "$global:Repo\\data\\update.lock" "${process.pid}"`);
    box.check();
    expect([box.waits(), box.started(), box.alerts()]).toEqual([1, false, []]);
    // The lock of an update that's gone doesn't count.
    box.set("during-wait.ps1");
    box.file("data/update.lock", "99999999");
    box.check();
    expect(box.started()).toBe(true);
  });

  it("not after you asked for it to stop, even if it had already ended", () => {
    box.ended();
    box.worker();
    expect(box.task("-Stop")).toMatchObject({ code: 0, out: expect.stringContaining("The worker isn't running.") });
    box.check();
    expect([box.started(), box.alerts()]).toEqual([false, []]);
    // Until you start it.
    expect(box.task("-Start -WaitSeconds 20 -StaySeconds 1").code).toBe(0);
    expect(existsSync(path.join(box.repo, "data", "worker.stop"))).toBe(false);
  });

  it("still tells you when the setup script is missing", () => {
    box.ended();
    box.drop("scripts/worker-task.ps1");
    expect(box.check().code).toBe(0);
    expect(box.alerts()).toEqual(["Dawn: the worker is off"]);
    expect(box.log()).toContain("it didn't start: ");
  });

  it("tells nothing but fixed text", () => {
    box.ended();
    box.check();
    expect(box.alertTexts()).toEqual(["Dawn: the worker is off|It ended, and starting it again didn't work. Open Dawn to see how to start it."]);
  });
});
