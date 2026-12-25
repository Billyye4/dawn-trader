// scripts/dashboard.ps1, which `npm run update` uses to find, stop and start the
// dashboard, run for real in Windows PowerShell against stand-in dashboards.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TIMEOUT = 40_000;
let root = "";
let repo = "";
let children: ChildProcess[] = [];
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "dawn-dashboard-"));
  repo = path.join(root, "my repo");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  copyFileSync("scripts/dashboard.ps1", path.join(repo, "scripts", "dashboard.ps1"));
});
afterEach(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) await new Promise((done) => { c.on("exit", done); c.kill(); });
  children = [];
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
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
function dashboard(port: number, ...args: string[]) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(repo, "scripts", "dashboard.ps1"), "-Port", String(port), ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}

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
