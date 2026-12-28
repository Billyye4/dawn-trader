// scripts/worker-task.ps1, which sets up, starts and stops the worker, run for
// real in Windows PowerShell. Nothing here touches the real scheduled task:
// made-up versions of the task commands stand in for Windows' own, the copy of
// the script under test names a task that doesn't exist, in case one of those
// ever fails, and everything lives in a temporary folder.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyScript, runWithMadeUpTasks, standInWorker, TASK } from "./helpers/scheduled-task";

const TIMEOUT = 40_000;
let root = "";
let repo = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "dawn-task-"));
  repo = path.join(root, "my repo");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, "data"));
  copyScript("worker-task.ps1", repo);
});
afterEach(() => {
  const started = path.join(repo, "data", "worker.lock");
  if (existsSync(started)) try { process.kill(Number(readFileSync(started, "utf8"))); } catch { /* already gone */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const task = (args: string) => runWithMadeUpTasks(root, repo, `'${path.join(repo, "scripts", "worker-task.ps1")}' ${args}`);
/** Each time the made-up task was set up. */
const registered = () => (existsSync(path.join(root, "registered.txt")) ? readFileSync(path.join(root, "registered.txt"), "utf8").trim().split(/\r?\n/) : []);
const starts = () => (existsSync(path.join(root, "starts.txt")) ? readFileSync(path.join(root, "starts.txt"), "utf8").trim().split(/\r?\n/).length : 0);

const worker = (options = {}) => standInWorker(root, options);

describe.skipIf(process.platform !== "win32")("starting the worker", () => {
  beforeEach(() => writeFileSync(path.join(repo, ".env"), 'DATABASE_URL="file:./data/dawn.db"\n'));

  it("says it's running only once it has stayed up, and then stops it on request", () => {
    worker();
    const r = task("-Start -WaitSeconds 20 -StaySeconds 2");
    expect(r.out).toMatch(/The worker is running \(pid \d+\)\./);
    expect(r.code).toBe(0);
    expect(starts()).toBe(1);
    expect(task("").out).toMatch(/^Worker:\s+running \(pid \d+\)/m);
    const stop = task("-Stop");
    expect(stop).toMatchObject({ code: 0, out: expect.stringContaining("The worker stopped.") });
    expect(task("").out).toMatch(/^Worker:\s+not running/m);
  }, TIMEOUT);

  it("fails when Windows takes the request but no worker appears, and shows the end of the log", () => {
    mkdirSync(path.join(repo, "data", "logs"));
    writeFileSync(path.join(repo, "data", "logs", "worker.log"), "first line\n" + "x\n".repeat(5) + "the reason\n");
    const r = task("-Start -WaitSeconds 3 -StaySeconds 1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("didn't start, or didn't stay up");
    expect(r.out).toContain("the reason");
    expect(r.out).not.toContain("first line");
    expect(starts()).toBeGreaterThan(1); // it kept asking
  }, TIMEOUT);

  it("fails when the worker starts and stops again", () => {
    worker({ livesMs: 3_000 }); // long enough to be seen running more than once
    expect(task("-Start -WaitSeconds 8 -StaySeconds 6").code).toBe(1);
  }, TIMEOUT);

  it("fails when the worker never writes its heartbeat", () => {
    worker({ beat: false });
    expect(task("-Start -WaitSeconds 5 -StaySeconds 1").code).toBe(1);
  }, TIMEOUT);

  it("doesn't ask again while Windows is still ending the last run", () => {
    writeFileSync(path.join(root, "ending"), "");
    expect(task("-Start -WaitSeconds 3 -StaySeconds 1").code).toBe(1);
    expect(starts()).toBe(0);
  }, TIMEOUT);

  it("clears a stop request that was still waiting", () => {
    writeFileSync(path.join(repo, "data", "worker.stop"), "");
    worker();
    expect(task("-Start -WaitSeconds 20 -StaySeconds 2").code).toBe(0);
    expect(starts()).toBe(1); // the old request didn't stop the new worker
  }, TIMEOUT);

  it("a task from an older version is updated before starting, once, to one with no window", () => {
    expect(task("").out).toContain("This task is from an older version.");
    worker();
    const r = task("-Start -WaitSeconds 20 -StaySeconds 1");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining(`Updated the '${TASK}' task to this version.`) });
    expect(registered()).toEqual([`${TASK}|Limited|Interactive|IgnoreNew|PT0S|PT1M`]); // no admin, one at a time, no time limit
    const action = JSON.parse(readFileSync(path.join(root, "action.json"), "utf8").replace(/^\uFEFF/, ""));
    const windows = path.join(process.env.SystemRoot!, "System32").toLowerCase();
    expect(action.Execute.toLowerCase()).toBe(`${windows}\\conhost.exe`);
    expect(action.Arguments.toLowerCase().startsWith(`--headless ${windows}\\windowspowershell\\v1.0\\powershell.exe -noprofile -noninteractive `)).toBe(true);
    expect(action.Arguments).toContain(`-File "${path.join(repo, "scripts", "worker-service.ps1")}" -Repo "${repo}" -Node "`);
    expect(action.WorkingDirectory).toBe(repo);
    expect(task("").out).not.toContain("older version");
    // Moved, or set up with another Node or program: out of date again.
    for (const change of [{ Execute: "powershell.exe" }, { Arguments: action.Arguments.replace("my repo", "old repo") }]) {
      writeFileSync(path.join(root, "action.json"), JSON.stringify({ ...action, ...change }));
      expect(task("").out).toContain("older version");
    }
    writeFileSync(path.join(root, "action.json"), JSON.stringify(action));
    expect(task("-Stop").code).toBe(0);
    expect(task("-Start -WaitSeconds 20 -StaySeconds 1").out).not.toContain("Updated the");
    expect(registered()).toHaveLength(1);
  }, TIMEOUT);

  it("doesn't change the task under a running worker, and says how to update it", () => {
    worker();
    expect(task("-Start -WaitSeconds 20 -StaySeconds 1").code).toBe(0);
    rmSync(path.join(root, "action.json")); // the older task again
    const r = task("-Start -WaitSeconds 20 -StaySeconds 1");
    expect(r).toMatchObject({ code: 0, out: expect.stringContaining("running from an older task") });
    expect(registered()).toHaveLength(1);
  }, TIMEOUT);

  it("installing sets the task up and starts the worker, but not over a running one", () => {
    worker();
    const r = task("-Install -WaitSeconds 20 -StaySeconds 1");
    expect(r).toMatchObject({ code: 0, out: expect.stringMatching(/Installed the 'Dawn test only' task[\s\S]*The worker is running/) });
    expect(registered()).toHaveLength(1);
    expect(task("-Install")).toMatchObject({ code: 1, out: expect.stringContaining("already running") });
    expect(registered()).toHaveLength(1);
  }, TIMEOUT);

  it("without the scheduled task, says how to install it", () => {
    writeFileSync(path.join(root, "no-task"), "");
    const r = task("-Start");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("-Install");
    expect(registered()).toEqual([]); // starting never sets one up by itself
    expect(task("").out).toMatch(/^Status:\s+not installed/m);
  }, TIMEOUT);
});
