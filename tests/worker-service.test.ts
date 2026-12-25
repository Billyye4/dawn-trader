// scripts/worker-service.ps1 keeps the worker running. These run the real script
// in Windows PowerShell with the options the scheduled task passes, and a small
// stand-in for the worker, so they need Windows; the last group runs anywhere.

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SERVICE = readFileSync("scripts/worker-service.ps1", "utf8");
const TASK = readFileSync("scripts/worker-task.ps1", "utf8");
const TIMEOUT = 30_000;

let root = "";
let repo = "";
let logs = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "dawn-service-"));
  repo = path.join(root, "my repo"); // a space, as many Windows paths have
  logs = path.join(root, "db folder", "logs");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  copyFileSync("scripts/worker-service.ps1", path.join(repo, "scripts", "worker-service.ps1"));
  // Stands in for the real alert script, which would show a notification.
  writeFileSync(path.join(repo, "scripts", "notify.ps1"),
    'Add-Content -Path (Join-Path $PSScriptRoot "alerts.txt") -Value "$env:DAWN_NOTIFY_TITLE|$env:DAWN_NOTIFY_BODY"; Write-Output "shown"\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The stand-in worker: exits with each code in turn, then repeats the last. */
function worker(...codes: number[]) {
  writeFileSync(path.join(repo, "worker.cjs"), `
    const fs = require("node:fs");
    const n = fs.existsSync("runs.txt") ? Number(fs.readFileSync("runs.txt", "utf8")) : 0;
    fs.writeFileSync("runs.txt", String(n + 1));
    console.log("worker line " + (n + 1));
    process.exit([${codes}][Math.min(n, ${codes.length - 1})]);`);
}
/** Runs the script as the task does, plus the two options that swap in the stand-in and skip the waits. */
const run = () => spawnSync("powershell.exe", [
  "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
  "-File", path.join(repo, "scripts", "worker-service.ps1"),
  "-Repo", repo, "-Node", process.execPath, "-LogDir", logs,
  "-Script", "worker.cjs", "-MinuteSeconds", "0",
], { encoding: "utf8" });
const log = () => readFileSync(path.join(logs, "worker.log"), "utf8");
const runs = () => Number(readFileSync(path.join(repo, "runs.txt"), "utf8"));
const alerts = path.join("scripts", "alerts.txt");

describe.skipIf(process.platform !== "win32")("the startup script, run as the scheduled task runs it", () => {
  it("starts the worker and ends when it exits cleanly (the 2026-12-22 bug: it failed before its first log line)", () => {
    worker(0);
    const r = run();
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(runs()).toBe(1);
    expect(log()).toMatch(/service: starting the worker\r?\nworker line 1\r?\n.*service: the worker exited cleanly; not restarting/);
    expect(existsSync(path.join(repo, alerts))).toBe(false);
  }, TIMEOUT);

  it("runs the same way through conhost --headless, which gives it no window", async () => {
    worker(3, 0);
    const conhost = path.join(process.env.SystemRoot!, "System32", "conhost.exe");
    const child = spawn(conhost, ["--headless", "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(repo, "scripts", "worker-service.ps1"),
      "-Repo", repo, "-Node", process.execPath, "-LogDir", logs, "-Script", "worker.cjs", "-MinuteSeconds", "0"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, timeout: TIMEOUT }); // it ends when its input closes
    expect(await new Promise((done) => child.on("exit", done))).toBe(0); // Windows sees the task end, and how
    expect(runs()).toBe(2);
    expect(log()).toContain("exited with code 3; starting it again in 1 min (crash 1 of 10)");
    expect(log()).toContain("the worker exited cleanly; not restarting");
  }, TIMEOUT);

  it("starts the worker again after a crash", () => {
    worker(3, 1, 0);
    expect(run().status).toBe(0);
    expect(runs()).toBe(3);
    expect(log()).toContain("exited with code 3; starting it again in 1 min (crash 1 of 10)");
    expect(log()).toContain("exited with code 1; starting it again in 2 min (crash 2 of 10)");
  }, TIMEOUT);

  it("gives up after 10 crashes in a row and shows an alert through the script next to it", () => {
    worker(7);
    expect(run().status).toBe(1);
    expect(runs()).toBe(10);
    expect(log()).toContain("crashed 10 times in a row (last exit code 7); giving up");
    expect(log()).toContain("alert: shown");
    expect(readFileSync(path.join(repo, alerts), "utf8").trim()).toMatch(/^Dawn: the worker stopped\|It crashed 10 times in a row[^|]*$/);
  }, TIMEOUT);

  it("still gives up cleanly when the alert script is missing", () => {
    rmSync(path.join(repo, "scripts", "notify.ps1"));
    worker(7);
    expect(run().status).toBe(1);
    expect(runs()).toBe(10);
    expect(log()).toContain("giving up");
  }, TIMEOUT);

  it("moves a log over 5 MB aside and keeps a smaller one", () => {
    mkdirSync(logs, { recursive: true });
    writeFileSync(path.join(logs, "worker.log"), "x".repeat(5 * 1024 * 1024 + 1));
    worker(0);
    run();
    expect(readFileSync(path.join(logs, "worker.old.log"), "utf8")).toHaveLength(5 * 1024 * 1024 + 1);
    expect(log()).not.toContain("xxx");
    run();
    expect(log().match(/starting the worker/g)).toHaveLength(2);
  }, TIMEOUT);
});

describe("the startup script's options", () => {
  it("needs only the ones the scheduled task passes", () => {
    const passed = /\$arguments = "(.*)"/.exec(TASK)![1].split("-File")[1].match(/ -[A-Z]\w+/g)!.map((s) => s.trim());
    const required = [...SERVICE.matchAll(/Mandatory = \$true\)\]\[\w+\]\$(\w+)/g)].map((m) => "-" + m[1]);
    expect(passed).toEqual(["-Repo", "-Node", "-LogDir"]);
    expect(required).toEqual(passed);
  });

  it.each(["scripts/worker-service.ps1", "scripts/worker-task.ps1", "scripts/notify.ps1", "scripts/dashboard.ps1"])("%s has no default that uses $PSScriptRoot", (file) => {
    const parts = readFileSync(file, "utf8").split("$ErrorActionPreference = "); // the first line after the options
    expect(parts).toHaveLength(2);
    expect(parts[0]).not.toContain("$PSScriptRoot");
  });
});
