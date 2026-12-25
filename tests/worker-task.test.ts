// scripts/worker-task.ps1, which sets up, starts and stops the worker, run for
// real in Windows PowerShell. Nothing here touches the real scheduled task:
// made-up versions of the task commands stand in for Windows' own, the copy of
// the script under test names a task that doesn't exist, in case one of those
// ever fails, and everything lives in a temporary folder.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TIMEOUT = 40_000;
/** Never the real task's name. */
const TASK = "Dawn test only";
let root = "";
let repo = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "dawn-task-"));
  repo = path.join(root, "my repo");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, "data"));
  const parts = readFileSync("scripts/worker-task.ps1", "utf8").split('"Dawn worker"');
  if (parts.length !== 2) throw new Error("The task's name must be set in one place, so these tests can change it.");
  writeFileSync(path.join(repo, "scripts", "worker-task.ps1"), parts.join(`"${TASK}"`));
});
afterEach(() => {
  const started = path.join(repo, "data", "worker.lock");
  if (existsSync(started)) try { process.kill(Number(readFileSync(started, "utf8"))); } catch { /* already gone */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const env = () => {
  const e: NodeJS.ProcessEnv = { ...process.env };
  delete e.DATABASE_URL;
  return e;
};

/**
 * Runs a script after setting up made-up task commands. Windows' own are loaded
 * first: PowerShell otherwise loads them at the first use of any of them, which
 * replaces the made-up ones halfway through (that once registered a real task).
 * If any is still Windows' own, nothing runs.
 */
function ps(command: string) {
  writeFileSync(path.join(root, "run.ps1"), `
$global:Root = '${root}'
$global:Node = '${process.execPath}'
Import-Module ScheduledTasks
function global:Get-ScheduledTask { [CmdletBinding()] param($TaskName) if (Test-Path "$global:Root\\no-task") { return }; [pscustomobject]@{
  State = $(if (Test-Path "$global:Root\\ending") { "Running" } else { "Ready" })
  Actions = @(if (Test-Path "$global:Root\\action.json") { Get-Content "$global:Root\\action.json" -Raw | ConvertFrom-Json } else { [pscustomobject]@{ Execute = "powershell.exe"; Arguments = "-WindowStyle Hidden" } })
} }
function global:Unregister-ScheduledTask { throw "Not in a test." }
function global:Register-ScheduledTask {
  param($TaskName, $Action, $Trigger, $Principal, $Settings, $Description, [switch]$Force)
  Add-Content "$global:Root\\registered.txt" "$TaskName|$($Principal.RunLevel)|$($Principal.LogonType)|$($Settings.MultipleInstances)|$($Settings.ExecutionTimeLimit)|$($Trigger.Delay)"
  @{ Execute = $Action.Execute; Arguments = $Action.Arguments; WorkingDirectory = $Action.WorkingDirectory } | ConvertTo-Json | Set-Content "$global:Root\\action.json" -Encoding UTF8
}
function global:Get-ScheduledTaskInfo { param($TaskName) [pscustomobject]@{ LastRunTime = "now"; LastTaskResult = 0 } }
function global:Start-ScheduledTask {
  param($TaskName)
  Add-Content "$global:Root\\starts.txt" "start"
  if (Test-Path "$global:Root\\worker.cjs") { Start-Process -FilePath $global:Node -ArgumentList '"${path.join(root, "worker.cjs")}"' -WorkingDirectory '${repo}' -WindowStyle Hidden }
}
foreach ($name in "Get-ScheduledTask", "Get-ScheduledTaskInfo", "Register-ScheduledTask", "Unregister-ScheduledTask", "Start-ScheduledTask") {
  if ((Get-Command $name).Source) { Write-Output "REAL COMMAND $name"; exit 99 }
}
& ${command}
$code = $LASTEXITCODE
if ((Get-Command Register-ScheduledTask).Source) { Write-Output "REAL COMMAND after the script"; exit 99 }
exit $code
`);
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "run.ps1")], { encoding: "utf8", env: env() });
  if (r.stdout.includes("REAL COMMAND")) throw new Error(r.stdout);
  return { code: r.status, out: r.stdout + r.stderr };
}
const task = (args: string) => ps(`'${path.join(repo, "scripts", "worker-task.ps1")}' ${args}`);
/** Each time the made-up task was set up. */
const registered = () => (existsSync(path.join(root, "registered.txt")) ? readFileSync(path.join(root, "registered.txt"), "utf8").trim().split(/\r?\n/) : []);
const starts = () => (existsSync(path.join(root, "starts.txt")) ? readFileSync(path.join(root, "starts.txt"), "utf8").trim().split(/\r?\n/).length : 0);

/** A stand-in worker: takes the lock, writes its heartbeat, and stops when asked, or by itself. */
function worker({ beat = true, livesMs = 60_000 } = {}) {
  writeFileSync(path.join(root, "worker.cjs"), `
    const fs = require("node:fs");
    fs.writeFileSync("data/worker.lock", String(process.pid));
    const heartbeat = (stoppedAt) => fs.writeFileSync("data/dawn.db.heartbeat", JSON.stringify({ pid: process.pid, stoppedAt }));
    if (${beat}) heartbeat(null);
    const end = () => { if (${beat}) heartbeat("now"); fs.rmSync("data/worker.lock", { force: true }); process.exit(0); };
    setTimeout(end, ${livesMs});
    setInterval(() => { if (fs.existsSync("data/worker.stop")) { fs.rmSync("data/worker.stop"); end(); } }, 100);`);
}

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
