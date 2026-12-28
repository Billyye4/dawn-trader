// Runs Dawn's scheduled task scripts for real in Windows PowerShell, but with
// made-up versions of Windows' own task commands, so no test can touch the real
// tasks. As a second guard, the copies of the scripts name tasks that don't exist.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Never the real task's name. */
export const TASK = "Dawn test only";

/** Copies a script into a made-up repo, with the made-up task name in it. */
export function copyScript(name: string, repo: string) {
  const parts = readFileSync(path.join("scripts", name), "utf8").split('"Dawn worker"');
  if (parts.length !== 2) throw new Error("The task's name must be set in one place, so these tests can change it.");
  writeFileSync(path.join(repo, "scripts", name), parts.join(`"${TASK}"`));
}

/**
 * Runs a script after setting up the made-up task commands. Windows' own are
 * loaded first: PowerShell otherwise loads them at the first use of any of them,
 * which replaces the made-up ones halfway through (that once registered a real
 * task). If any is still Windows' own, nothing runs.
 *
 * Files in `root` steer it: "no-task" and "no-check" (not set up), "ending" (the
 * worker's task still runs), "check-fails" (the check can't be set up).
 * "during-wait.ps1" runs in place of a sleep of 7 seconds; $global:Skew moves the clock, in minutes.
 */
export function runWithMadeUpTasks(root: string, repo: string, command: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DATABASE_URL;
  writeFileSync(path.join(root, "run.ps1"), `
$global:Root = '${root}'
$global:Repo = '${repo}'
$global:Node = '${process.execPath}'
$global:Skew = 0
Import-Module ScheduledTasks
function global:Get-FileFor([string]$TaskName, [string]$name) { "$global:Root\\$(if ($TaskName -eq '${TASK} check') { 'check-' })$name" }
function global:Get-ScheduledTask {
  [CmdletBinding()] param($TaskName)
  if ($TaskName -notin '${TASK}', '${TASK} check') { throw "Unexpected task $TaskName" }
  $check = $TaskName -like "* check"
  if (Test-Path $(if ($check) { "$global:Root\\no-check" } else { "$global:Root\\no-task" })) { return }
  $action = Get-FileFor $TaskName "action.json"
  if ($check -and -not (Test-Path $action)) { return }
  [pscustomobject]@{
    State = $(if (-not $check -and (Test-Path "$global:Root\\ending")) { "Running" } else { "Ready" })
    Actions = @(if (Test-Path $action) { Get-Content $action -Raw | ConvertFrom-Json } else { [pscustomobject]@{ Execute = "powershell.exe"; Arguments = "-WindowStyle Hidden" } })
  }
}
function global:Unregister-ScheduledTask {
  [CmdletBinding(SupportsShouldProcess)] param($TaskName)
  Add-Content "$global:Root\\removed.txt" $TaskName
}
function global:Register-ScheduledTask {
  param($TaskName, $Action, $Trigger, $Principal, $Settings, $Description, [switch]$Force)
  if ($TaskName -like "* check" -and (Test-Path "$global:Root\\check-fails")) { throw "Made-up failure." }
  Add-Content (Get-FileFor $TaskName "registered.txt") "$TaskName|$($Principal.RunLevel)|$($Principal.LogonType)|$($Settings.MultipleInstances)|$($Settings.ExecutionTimeLimit)|$($Trigger.Delay)$($Trigger.Repetition.Interval)$($Trigger.Repetition.Duration)"
  @{ Execute = $Action.Execute; Arguments = $Action.Arguments; WorkingDirectory = $Action.WorkingDirectory } | ConvertTo-Json | Set-Content (Get-FileFor $TaskName "action.json") -Encoding UTF8
}
function global:Get-ScheduledTaskInfo { param($TaskName) [pscustomobject]@{ LastRunTime = "now"; LastTaskResult = 0 } }
function global:Start-ScheduledTask {
  param($TaskName)
  Add-Content "$global:Root\\starts.txt" $TaskName
  if (Test-Path "$global:Root\\worker.cjs") { Start-Process -FilePath $global:Node -ArgumentList '"${path.join(root, "worker.cjs")}"' -WorkingDirectory '${repo}' -WindowStyle Hidden }
}
function global:Get-Date { (Microsoft.PowerShell.Utility\\Get-Date).AddMinutes($global:Skew) }
function global:Start-Sleep {
  param($Seconds, $Milliseconds)
  if ($Seconds -ne 7) { if ($Milliseconds) { Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds $Milliseconds } else { Microsoft.PowerShell.Utility\\Start-Sleep -Seconds $Seconds }; return }
  Add-Content "$global:Root\\waited.txt" "wait"
  if (Test-Path "$global:Root\\during-wait.ps1") { & "$global:Root\\during-wait.ps1" }
}
foreach ($name in "Get-ScheduledTask", "Get-ScheduledTaskInfo", "Register-ScheduledTask", "Unregister-ScheduledTask", "Start-ScheduledTask") {
  if ((Get-Command $name).Source) { Write-Output "REAL COMMAND $name"; exit 99 }
}
& ${command}
$code = $LASTEXITCODE
if ((Get-Command Register-ScheduledTask).Source) { Write-Output "REAL COMMAND after the script"; exit 99 }
exit $code
`);
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "run.ps1")], { encoding: "utf8", env });
  if (r.stdout.includes("REAL COMMAND")) throw new Error(r.stdout);
  return { code: r.status, out: r.stdout + r.stderr };
}

/** A stand-in worker: takes the lock, writes its heartbeat, and stops when asked, or by itself. */
export function standInWorker(root: string, { beat = true, livesMs = 60_000 } = {}) {
  writeFileSync(path.join(root, "worker.cjs"), `
    const fs = require("node:fs");
    fs.writeFileSync("data/worker.lock", String(process.pid));
    const now = new Date().toISOString();
    const heartbeat = (stoppedAt) => fs.writeFileSync("data/dawn.db.heartbeat", JSON.stringify({ pid: process.pid, startedAt: now, at: now, tickStartedAt: null, stoppedAt }));
    if (${beat}) heartbeat(null);
    const end = () => { if (${beat}) heartbeat(new Date().toISOString()); fs.rmSync("data/worker.lock", { force: true }); process.exit(0); };
    setTimeout(end, ${livesMs});
    setInterval(() => { if (fs.existsSync("data/worker.stop")) { fs.rmSync("data/worker.stop"); end(); } }, 100);`);
}
