// A made-up Dawn folder to run scripts/worker-check.ps1 in, for real, in Windows PowerShell.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { copyScript, runWithMadeUpTasks, standInWorker } from "./scheduled-task";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export function checkFolder() {
  const root = mkdtempSync(path.join(tmpdir(), "dawn-check-"));
  const repo = path.join(root, "my repo");
  const db = path.join(repo, "data", "dawn.db");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, "data"));
  for (const script of ["worker-task.ps1", "worker-check.ps1"]) copyScript(script, repo);
  writeFileSync(path.join(repo, ".env"), 'DATABASE_URL="file:./data/dawn.db"\n');
  // Stands in for the real alert script. "alerts-off" makes it answer as Windows does when notifications are off.
  writeFileSync(path.join(repo, "scripts", "notify.ps1"), `
if (Test-Path (Join-Path $PSScriptRoot "alerts-off")) { Add-Content (Join-Path $PSScriptRoot "refused.txt") $env:DAWN_NOTIFY_TITLE; Write-Output "off"; exit 3 }
Add-Content -Path (Join-Path $PSScriptRoot "alerts.txt") -Value "$env:DAWN_NOTIFY_TITLE|$env:DAWN_NOTIFY_BODY"
Write-Output "shown"
exit 0
`);
  const children: ChildProcess[] = [];
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const lines = (...file: string[]) => (existsSync(path.join(...file)) ? readFileSync(path.join(...file), "utf8").split(/\r?\n/).filter((l) => l.trim()) : []);
  const box = {
    root, repo, ago,
    beat: (over: object = {}) => writeFileSync(`${db}.heartbeat`, JSON.stringify({ pid: 999_999_99, startedAt: ago(5 * HOUR), at: ago(20_000), tickStartedAt: null, stoppedAt: null, ...over })),
    beatText: (text: string) => writeFileSync(`${db}.heartbeat`, text),
    /** The worker ended without being stopped, this long ago. */
    ended: (ms = 10 * MINUTE) => box.beat({ at: ago(ms) }),
    set: (name: string, text = "") => writeFileSync(path.join(root, name), text),
    file: (name: string, text = "") => writeFileSync(path.join(repo, name), text),
    drop: (name: string) => rmSync(path.join(repo, name), { force: true }),
    worker: (options = {}) => standInWorker(root, options),
    check: () => runWithMadeUpTasks(root, repo, `'${path.join(repo, "scripts", "worker-check.ps1")}' -Repo '${repo}' -Database '${db}' -AgainSeconds 7 -StartSeconds 4 -StaySeconds 1`),
    task: (args: string) => runWithMadeUpTasks(root, repo, `'${path.join(repo, "scripts", "worker-task.ps1")}' ${args}`),
    alerts: () => lines(repo, "scripts", "alerts.txt").map((l) => l.split("|")[0]),
    alertTexts: () => lines(repo, "scripts", "alerts.txt"),
    refused: () => lines(repo, "scripts", "refused.txt"),
    waits: () => lines(root, "waited.txt").length,
    started: () => lines(root, "starts.txt").length > 0,
    log: () => lines(repo, "data", "logs", "worker-check.log").join("\n"),
    memory: () => JSON.parse(readFileSync(`${db}.check`, "utf8")) as { told: string; unsent: string; tries: number; starts: string[] },
    remember: (memory: object) => writeFileSync(`${db}.check`, JSON.stringify({ told: "", unsent: "", tries: 0, starts: [], ...memory })),
    memoryText: (text: string) => writeFileSync(`${db}.check`, text),
    /** A real Node process that does nothing. */
    async idle() {
      const startedAt = new Date().toISOString();
      const child = spawn(process.execPath, ["-e", "console.log('up'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"] });
      children.push(child);
      await new Promise((up) => child.stdout!.once("data", up));
      return { pid: child.pid!, startedAt };
    },
    clean() {
      for (const c of children) c.kill();
      const lock = path.join(repo, "data", "worker.lock");
      if (existsSync(lock)) try { process.kill(Number(readFileSync(lock, "utf8"))); } catch { /* already gone */ }
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
  return box;
}
