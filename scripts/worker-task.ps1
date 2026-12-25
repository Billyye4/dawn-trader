# Keeps Dawn's worker running without a PowerShell window: a Windows scheduled
# task, for your account only, that starts it when you sign in and starts it
# again if it crashes (scripts/worker-service.ps1).
#
#   npm run worker:task                 what it would set up, and its status
#   npm run worker:task -- -Install     create or update the task, then start it
#   npm run worker:task -- -Start       start it now, and check that it stays up; updates an older task first
#   npm run worker:task -- -Stop        stop the worker cleanly (within about a minute)
#   npm run worker:task -- -Remove      stop it and delete the task
#
# It needs no admin rights and stores no password: it runs only while you're
# signed in, as you, at below-normal priority. Logs go to worker.log in a
# logs folder next to the database (never prices or balances).
#
# Stop any worker you started by hand (Ctrl+C) before -Install: only one runs
# at a time, and a second copy just exits.

param(
  [switch]$Install, [switch]$Start, [switch]$Stop, [switch]$Remove,
  # How long to give the worker to start, and how long it must then stay up: only tests change them.
  [int]$WaitSeconds = 90,
  [int]$StaySeconds = 10
)

$ErrorActionPreference = "Stop"
$TaskName = "Dawn worker"
$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Get-DatabaseFile {
  $url = $env:DATABASE_URL
  $envFile = Join-Path $Repo ".env"
  if (-not $url -and (Test-Path $envFile)) {
    $line = Select-String -Path $envFile -Pattern '^\s*DATABASE_URL\s*=\s*["'']?(.*?)["'']?\s*$' | Select-Object -First 1
    if ($line) { $url = $line.Matches[0].Groups[1].Value }
  }
  if (-not $url -or -not $url.StartsWith("file:")) { throw "DATABASE_URL in .env isn't a SQLite file: URL." }
  $file = $url.Substring(5).Split("?")[0]
  if (-not [System.IO.Path]::IsPathRooted($file)) { $file = Join-Path $Repo $file }
  return [System.IO.Path]::GetFullPath($file)
}

# The running worker's process id, or $null. A lock file left by a worker that
# crashed or was killed names a process that's gone (or is no longer node), so
# it doesn't count; the worker clears such a lock itself when it next starts.
function Get-WorkerPid {
  $lock = Join-Path $Repo "data\worker.lock"
  if (-not (Test-Path $lock)) { return $null }
  $text = (Get-Content $lock -Raw -ErrorAction SilentlyContinue)
  $id = 0
  if (-not [int]::TryParse(("" + $text).Trim(), [ref]$id) -or $id -le 0) { return $null }
  $process = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($process -and $process.ProcessName -eq "node") { return $id }
  return $null
}

function Request-Stop {
  $lock = Join-Path $Repo "data\worker.lock"
  if (-not (Get-WorkerPid)) { Write-Output "The worker isn't running."; return }
  New-Item -ItemType File -Force -Path (Join-Path $Repo "data\worker.stop") | Out-Null
  Write-Output "Asked the worker to stop; waiting for it to finish its current job..."
  for ($i = 0; $i -lt 120 -and (Test-Path $lock); $i++) { Start-Sleep -Seconds 2 }
  if (Test-Path $lock) { Write-Output "It hasn't stopped after 4 minutes. A long job may still be running; check worker.log." }
  else { Write-Output "The worker stopped." }
}

# Whether this worker wrote its heartbeat, which it does once it's really up.
function Test-Heartbeat([int]$Id) {
  try { $beat = Get-Content "$(Get-DatabaseFile).heartbeat" -Raw | ConvertFrom-Json } catch { return $false }
  return $beat.pid -eq $Id -and -not $beat.stoppedAt
}

# Starts the task, then waits for a worker that is up and stays up. Starting a
# task only asks Windows to do it, and a worker can stop again right away.
function Start-Worker {
  Remove-Item (Join-Path $Repo "data\worker.stop") -ErrorAction SilentlyContinue # a stop still waiting no longer counts
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  $seen = 0
  while ((Get-Date) -lt $deadline) {
    $id = Get-WorkerPid
    if (-not $id) {
      $seen = 0
      # Windows ignores a start while the last run is still ending, so ask again until it takes.
      if ((Get-ScheduledTask -TaskName $TaskName).State -ne "Running") { Start-ScheduledTask -TaskName $TaskName }
    } elseif ($id -ne $seen) {
      $seen = $id
      $since = Get-Date
    } elseif (((Get-Date) - $since).TotalSeconds -ge $StaySeconds -and (Test-Heartbeat $id)) {
      Write-Output "The worker is running (pid $id)."
      return
    }
    Start-Sleep -Seconds 1
  }
  $log = Join-Path $logDir "worker.log"
  Write-Output "The worker didn't start, or didn't stay up. The end of $($log):"
  if (Test-Path $log) { Get-Content $log -Tail 5 -Encoding UTF8 }
  exit 1
}

$node = (Get-Command node -ErrorAction Stop).Source
$logDir = Join-Path (Split-Path -Parent (Get-DatabaseFile)) "logs"
$service = Join-Path $Repo "scripts\worker-service.ps1"
# conhost --headless gives the worker a console with no window. PowerShell's own
# "-WindowStyle Hidden" doesn't when Windows Terminal is the default: the worker sat in an
# ordinary window titled "claude", and closing it ended the worker with nothing in the log (2026-12-24).
$program = "$env:SystemRoot\System32\conhost.exe"
$arguments = "--headless $env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$service`" -Repo `"$Repo`" -Node `"$node`" -LogDir `"$logDir`""
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
# A task from an older version, or from before Dawn or Node moved, starts the worker the wrong way.
$outdated = $task -and ($task.Actions[0].Execute -ne $program -or $task.Actions[0].Arguments -ne $arguments)

function Register-Worker {
  $user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $action = New-ScheduledTaskAction -Execute $program -Argument $arguments -WorkingDirectory $Repo
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
  $trigger.Delay = "PT1M" # let the network come up after sign-in
  $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -Priority 7
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description "Runs Dawn's worker (refreshes, backups, research) while you're signed in. Created by npm run worker:task." -Force | Out-Null
}

if ($Stop) {
  Request-Stop
  if (Get-WorkerPid) { exit 1 }
  exit 0
}

if ($Remove) {
  Request-Stop
  if ($task) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Deleted the '$TaskName' task. Start the worker by hand with npm run worker."
  } else { Write-Output "There's no '$TaskName' task." }
  exit 0
}

if ($Start) {
  if (-not $task) { throw "There's no '$TaskName' task yet. Run npm run worker:task -- -Install first." }
  if ($outdated -and (Get-WorkerPid)) {
    Write-Output "The worker is running from an older task. To update it, stop the worker (-Stop), then start it again."
  } elseif ($outdated) {
    Register-Worker
    Write-Output "Updated the '$TaskName' task to this version."
  }
  Write-Output "Starting the worker, and checking that it stays up..."
  Start-Worker
  exit 0
}

if ($Install) {
  if (Get-WorkerPid) {
    Write-Output "A worker is already running. Stop it first (Ctrl+C in its window, or npm run worker:task -- -Stop), then run this again."
    exit 1
  }
  Register-Worker
  Write-Output "Installed the '$TaskName' task. It starts the worker a minute after you sign in, and again if it crashes."
  Write-Output "Log: $(Join-Path $logDir 'worker.log')"
  Start-Worker
  exit 0
}

# No switch: show the plan and the current state, change nothing.
Write-Output "Task:      '$TaskName', for $([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) only, no admin, no stored password"
Write-Output "Starts:    a minute after you sign in; again after a crash (1 to 15 min apart, up to 10 times)"
Write-Output "Runs:      $node --import tsx worker/index.ts, in $Repo, with no window, below-normal priority"
Write-Output "Log:       $(Join-Path $logDir 'worker.log')"
if ($task) {
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Output "Status:    installed, $($task.State); last run $($info.LastRunTime), result $($info.LastTaskResult)"
  if ($outdated) { Write-Output "           This task is from an older version. Stop the worker, then start it again, to update it." }
} else {
  Write-Output "Status:    not installed. Run npm run worker:task -- -Install to set it up."
}
$workerPid = Get-WorkerPid
if ($workerPid) { Write-Output "Worker:    running (pid $workerPid)" }
elseif (Test-Path (Join-Path $Repo "data\worker.lock")) { Write-Output "Worker:    not running (an old lock file from a worker that crashed or was killed; it's cleared on the next start)" }
else { Write-Output "Worker:    not running" }
