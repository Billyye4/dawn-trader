// The PowerShell scripts `npm run update` uses to stop and start Dawn, run for
// real in Windows PowerShell. Nothing here touches the real scheduled task:
// made-up versions of the task commands stand in for Windows' own, and
// everything lives in a temporary folder.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TIMEOUT = 40_000;
let root = "";
let repo = "";
let children: ChildProcess[] = [];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "dawn-update-win-"));
  repo = path.join(root, "my repo");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, "data"));
  for (const f of ["worker-task.ps1", "dashboard.ps1"]) copyFileSync(`scripts/${f}`, path.join(repo, "scripts", f));
});
afterEach(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) await new Promise((done) => { c.on("exit", done); c.kill(); });
  children = [];
  const started = path.join(repo, "data", "worker.lock");
  if (existsSync(started)) try { process.kill(Number(readFileSync(started, "utf8"))); } catch { /* already gone */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const env = () => {
  const e: NodeJS.ProcessEnv = { ...process.env };
  delete e.DATABASE_URL;
  return e;
};

/** Runs a script after setting up made-up task commands, which a script finds before Windows' own. */
function ps(command: string) {
  writeFileSync(path.join(root, "run.ps1"), `
$global:Root = '${root}'
$global:Node = '${process.execPath}'
function global:Get-ScheduledTask { [CmdletBinding()] param($TaskName) if (Test-Path "$global:Root\\no-task") { return }; [pscustomobject]@{ State = $(if (Test-Path "$global:Root\\ending") { "Running" } else { "Ready" }) } }
function global:Get-ScheduledTaskInfo { param($TaskName) [pscustomobject]@{ LastRunTime = "now"; LastTaskResult = 0 } }
function global:Start-ScheduledTask {
  param($TaskName)
  Add-Content "$global:Root\\starts.txt" "start"
  if (Test-Path "$global:Root\\worker.cjs") { Start-Process -FilePath $global:Node -ArgumentList '"${path.join(root, "worker.cjs")}"' -WorkingDirectory '${repo}' -WindowStyle Hidden }
}
& ${command}
exit $LASTEXITCODE
`);
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "run.ps1")], { encoding: "utf8", env: env() });
  return { code: r.status, out: r.stdout + r.stderr };
}
const task = (args: string) => ps(`'${path.join(repo, "scripts", "worker-task.ps1")}' ${args}`);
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

  it("without the scheduled task, says how to install it", () => {
    writeFileSync(path.join(root, "no-task"), "");
    const r = task("-Start");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("-Install");
    expect(task("").out).toMatch(/^Status:\s+not installed/m);
  }, TIMEOUT);
});

/** A free port, and a stand-in dashboard listening on it: "node <folder>/node_modules/next/dist/bin/next <command>". */
async function listen(folder: string, command: string) {
  const bin = path.join(folder, "node_modules", "next", "dist", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "next"), "require('node:http').createServer((_, r) => r.end('Dawn')).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('up'));");
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(bin, "next"), command, "-H", "127.0.0.1"], { env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  await new Promise((up) => child.stdout!.once("data", up));
  return { port, child };
}
async function freePort() {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((closed) => probe.close(closed));
  return port;
}
const dashboard = (port: number, args = "") => ps(`'${path.join(repo, "scripts", "dashboard.ps1")}' -Port ${port} ${args}`);

describe.skipIf(process.platform !== "win32")("finding and stopping the dashboard", () => {
  it("finds this folder's own dashboard and stops it", async () => {
    const { port, child } = await listen(repo, "start");
    expect(dashboard(port).out.trim()).toBe(`dawn ${child.pid}`);
    expect(dashboard(port, "-Stop")).toMatchObject({ code: 0, out: expect.stringContaining("The dashboard stopped.") });
    expect(dashboard(port).out.trim()).toBe("none");
  }, TIMEOUT);

  it.each([["closes the window -Start opened", "title Dawn dashboard & npm.cmd start", true], ["leaves a window you opened yourself open", "title My window & npm.cmd start", false]])("%s", async (_, command, closes) => {
    const bin = path.join(repo, "node_modules", "next", "dist", "bin", "next");
    mkdirSync(path.dirname(bin), { recursive: true });
    writeFileSync(bin, "require('node:http').createServer((_, r) => r.end('Dawn')).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('dashboard up'));");
    writeFileSync(path.join(repo, "package.json"), JSON.stringify({ scripts: { start: `node "${bin}" start` } }));
    const port = await freePort();
    // As -Start opens it (Windows adds the space at the end), but hidden, so the tests don't flash a window.
    const window = spawn("cmd.exe", [`/k ${command} `], { cwd: repo, env: { ...process.env, PORT: String(port) }, windowsVerbatimArguments: true, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    children.push(window);
    await new Promise<void>((up) => window.stdout!.on("data", (d) => { if (String(d).includes("dashboard up")) up(); }));
    expect(dashboard(port, "-Stop").code).toBe(0);
    expect(dashboard(port).out.trim()).toBe("none");
    await new Promise((r) => setTimeout(r, 300));
    expect(window.exitCode !== null || window.signalCode !== null).toBe(closes);
  }, TIMEOUT);

  it("opens the window with the command it later looks for", () => {
    expect(readFileSync("scripts/dashboard.ps1", "utf8")).toContain('-ArgumentList "/k $WindowCommand"');
  });

  it("stopping when nothing runs is fine", async () => {
    expect(dashboard(await freePort(), "-Stop")).toMatchObject({ code: 0, out: expect.stringContaining("isn't running") });
  }, TIMEOUT);

  it.each([["another folder's dashboard", "other repo", "start"], ["a folder whose name starts the same", "my repo 2", "start"], ["a dev server", "my repo", "dev"]])("leaves %s alone", async (_, folder, command) => {
    const { port, child } = await listen(path.join(root, folder), command);
    expect(dashboard(port).out.trim()).toBe(`other ${child.pid} node.exe`);
    expect(dashboard(port, "-Stop")).toMatchObject({ code: 1, out: expect.stringContaining("Left alone.") });
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("Dawn");
  }, TIMEOUT);
});
