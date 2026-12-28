// scripts/worker-task.ps1 setting up the second task, "Dawn worker check". Like
// worker-task.test.ts, it uses made-up task commands and never touches your tasks.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK } from "./helpers/scheduled-task";
import { checkFolder } from "./helpers/worker-check";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.skipIf(process.platform !== "win32")("the check that watches the worker", () => {
  let box: ReturnType<typeof checkFolder>;
  beforeEach(() => { box = checkFolder(); });
  afterEach(() => box.clean());
  const { task, worker } = { task: (args: string) => box.task(args), worker: () => box.worker() };
  const lines = (name: string) => (existsSync(path.join(box.root, name)) ? readFileSync(path.join(box.root, name), "utf8").trim().split(/\r?\n/) : []);
  const checks = () => lines("check-registered.txt");
  const removed = () => lines("removed.txt");
  const registered = () => lines("registered.txt");
  const actionFile = () => path.join(box.root, "check-action.json");
  const action = () => JSON.parse(readFileSync(actionFile(), "utf8").replace(/^\uFEFF/, "")) as { Execute: string; Arguments: string; WorkingDirectory: string };

  it("starting sets it up once, every 10 minutes for good, with no window and no admin", () => {
    worker();
    expect(task("").out).toMatch(/^Check:.*not installed$/m);
    const r = task("-Start -WaitSeconds 20 -StaySeconds 1");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining(`Set up the '${TASK} check' task`) });
    expect(checks()).toEqual([`${TASK} check|Limited|Interactive|IgnoreNew|PT15M|PT10M`]);
    const a = action();
    expect(a.Execute.toLowerCase()).toMatch(/\\system32\\conhost\.exe$/);
    expect(a.Arguments).toMatch(/^--headless /);
    expect(a.Arguments).toContain(`-File "${path.join(box.repo, "scripts", "worker-check.ps1")}" -Repo "${box.repo}" -Database "${path.join(box.repo, "data", "dawn.db")}"`);
    expect(a.WorkingDirectory).toBe(box.repo);
    expect(task("").out).toMatch(/^Check:.*installed, Ready$/m);
    // Already on: a second start, as an update does, changes nothing.
    task("-Start -WaitSeconds 20 -StaySeconds 1");
    expect(checks()).toHaveLength(1);
    // Moved or older: set up again, even though the worker is running.
    writeFileSync(actionFile(), JSON.stringify({ ...a, Arguments: a.Arguments.replace("my repo", "old repo") }));
    expect(task("").out).toMatch(/^Check:.*from an older version$/m);
    task("-Start -WaitSeconds 20 -StaySeconds 1");
    expect(checks()).toHaveLength(2);
  });

  it("passes the check only the options it needs", () => {
    const passed = /\$checkArguments = "(.*)"/.exec(readFileSync("scripts/worker-task.ps1", "utf8"))![1].split("-File")[1].match(/ -[A-Z]\w+/g)!.map((s) => s.trim());
    const required = [...readFileSync("scripts/worker-check.ps1", "utf8").matchAll(/Mandatory = \$true\)\]\[\w+\]\$(\w+)/g)].map((m) => "-" + m[1]);
    expect(passed).toEqual(required);
  });

  it("installing sets up both, and removing deletes both", () => {
    worker();
    task("-Install -WaitSeconds 20 -StaySeconds 1");
    expect([registered().length, checks().length]).toEqual([1, 1]);
    const r = task("-Remove");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("The worker stopped.") });
    expect(removed()).toEqual([`${TASK} check`, TASK]); // the check first, so it can't start the worker meanwhile
  });

  it("the worker still starts when the check can't be set up", () => {
    writeFileSync(path.join(box.root, "check-fails"), "");
    worker();
    const r = task("-Start -WaitSeconds 20 -StaySeconds 1");
    expect(r).toMatchObject({ code: 0, out: expect.stringMatching(/couldn't be set up: Made-up failure\.[\s\S]*The worker is running/) });
  });

  it("stopping leaves the check in place", () => {
    worker();
    task("-Start -WaitSeconds 20 -StaySeconds 1");
    task("-Stop");
    expect(removed()).toEqual([]);
  });
});
