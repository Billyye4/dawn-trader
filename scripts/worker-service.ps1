# Runs Dawn's worker in the background and starts it again if it crashes.
# The "Dawn worker" scheduled task runs this at sign-in (see worker-task.ps1);
# you don't need to run it yourself.
#
# - A clean exit (exit code 0: stopped on request, or another worker was
#   already running) ends it.
# - A crash starts the worker again after a pause that grows from 1 to 15
#   minutes. After 10 crashes in a row it gives up, says so in the log and
#   shows a Windows alert; Today then shows the worker as stopped responding.
# - Output goes to worker.log in the logs folder next to the database. The
#   worker never logs prices or balances. A log over 5 MB is moved to
#   worker.old.log first.

param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [Parameter(Mandatory = $true)][string]$Node,
  [Parameter(Mandatory = $true)][string]$LogDir,
  # Seconds in a "minute" of waiting: only tests shorten it.
  [int]$MinuteSeconds = 60,
  # What to run in place of the worker: only tests change it.
  [string]$Script = "--import tsx worker/index.ts",
  # The script that shows a Windows alert: notify.ps1 next to this one unless given.
  [string]$Notify = ""
)

$ErrorActionPreference = "Stop"
# Not a default in param(): Windows PowerShell 5.1 leaves $PSScriptRoot empty there when a
# script is run with -File, as the scheduled task does, and the script fails before it can log.
if (-not $Notify) { $Notify = Join-Path $PSScriptRoot "notify.ps1" }
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$log = Join-Path $LogDir "worker.log"

function Write-Log([string]$message) {
  # UTF-8 without a byte-order mark, like the worker's own lines (PowerShell 5.1 adds one otherwise).
  $line = "$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'))  service: $message$([Environment]::NewLine)"
  [System.IO.File]::AppendAllText($log, $line, (New-Object System.Text.UTF8Encoding $false))
}

if ((Test-Path $log) -and (Get-Item $log).Length -gt 5MB) {
  Move-Item -Force $log (Join-Path $LogDir "worker.old.log")
}

Set-Location $Repo
$crashes = 0
while ($true) {
  Write-Log "starting the worker"
  $started = Get-Date
  # cmd does the redirection, so the worker's own lines go to the log as written.
  & cmd.exe /d /c "`"$Node`" $Script >> `"$log`" 2>&1"
  $code = $LASTEXITCODE
  if ($code -eq 0) {
    Write-Log "the worker exited cleanly; not restarting"
    break
  }
  # A run of over an hour wasn't a crash loop: start counting again.
  if (((Get-Date) - $started).TotalHours -ge 1) { $crashes = 0 }
  $crashes++
  if ($crashes -ge 10) {
    Write-Log "the worker crashed 10 times in a row (last exit code $code); giving up. Start it with npm run worker:task -- -Start once fixed."
    # The worker sends Dawn's other alerts, so this one has to come from here.
    $env:DAWN_NOTIFY_TITLE = "Dawn: the worker stopped"
    $env:DAWN_NOTIFY_BODY = "It crashed 10 times in a row and won't restart by itself. Open Today to check it."
    try {
      $shown = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Notify
      Write-Log "alert: $shown"
    } catch { Write-Log "alert failed: $($_.Exception.Message)" }
    exit 1
  }
  $wait = [Math]::Min(15, [Math]::Pow(2, $crashes - 1))
  Write-Log "the worker exited with code $code; starting it again in $wait min (crash $crashes of 10)"
  Start-Sleep -Seconds ($wait * $MinuteSeconds)
}
