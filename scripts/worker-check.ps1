# Looks whether Dawn's worker is on, and starts it again if it ended without
# being stopped. The "Dawn worker check" scheduled task runs this every 10
# minutes (see worker-task.ps1); you don't need to run it yourself.
#
# The worker sends Dawn's other alerts, so it can't say that it's off itself.
# This needs nothing from Dawn's own code or packages: a broken install would
# stop both.
#
# - It reads the heartbeat file the worker rewrites every minute, by the same
#   rules as Dawn's pages (src/lib/worker/heartbeat.ts).
# - Anything wrong is looked at again 2 minutes later, so a PC that just woke
#   up isn't a false alarm.
# - It starts the worker at most 3 times a day, and never one you stopped, or
#   while Dawn is being updated.
# - What it told you is kept in dawn.db.check next to the database, and what it
#   did in worker-check.log. Both hold times only, never prices or balances.

param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [Parameter(Mandatory = $true)][string]$Database,
  # Only tests shorten these.
  [int]$AgainSeconds = 120,
  [int]$StartSeconds = 90,
  [int]$StaySeconds = 10
)

$ErrorActionPreference = "Stop"
$TaskName = "Dawn worker"
$StaleMinutes = 3     # STALE_AFTER_MS in heartbeat.ts
$StuckMinutes = 30    # STUCK_AFTER_MS in heartbeat.ts
$MaxStarts = 3        # a day
$CrashingMinutes = 30 # worker-service.ps1 starts a crashed worker again by itself; this long is too long
$ReminderHours = 4    # after you stopped it
$MaxTries = 3         # for an alert Windows didn't show

$Heartbeat = "$Database.heartbeat"
$MemoryFile = "$Database.check"
$LogDir = Join-Path (Split-Path -Parent $Database) "logs"

$Texts = @{
  back       = @("Dawn: the worker is back", "It had ended, so Dawn started it again. Prices weren't updating in between.")
  off        = @("Dawn: the worker is off", "It ended, and starting it again didn't work. Open Dawn to see how to start it.")
  limit      = @("Dawn: the worker keeps ending", "Dawn won't start it again by itself today. Open Dawn to see how to start it.")
  crashing   = @("Dawn: the worker keeps crashing", "It's still trying to start by itself, and prices aren't updating. Open Dawn to check it.")
  stuck      = @("Dawn: the worker looks stuck", "Prices may be old. Open Dawn to see what to do.")
  reminder   = @("Dawn: the worker is still off", "You stopped it a while ago, so prices aren't updating. Open Dawn to see how to start it.")
  unreadable = @("Dawn: is the worker on?", "Dawn can't tell, because the file that says so is missing or broken. Open Dawn to check it.")
}

function Write-Log([string]$message) {
  # A log of its own: Windows doesn't let anything else write to worker.log while the worker is on.
  New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
  $line = "$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'))  $message$([Environment]::NewLine)"
  [System.IO.File]::AppendAllText((Join-Path $LogDir "worker-check.log"), $line, (New-Object System.Text.UTF8Encoding $false))
}

function ConvertTo-Time($text) {
  return [DateTimeOffset]::Parse([string]$text, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal)
}

# What the heartbeat says: State, and Key, which names this one outage so it's told once.
function Get-State {
  $now = [DateTimeOffset]::UtcNow
  try {
    $beat = Get-Content $Heartbeat -Raw | ConvertFrom-Json
    $at = ConvertTo-Time $beat.at
    $started = ConvertTo-Time $beat.startedAt
    $id = [int]$beat.pid
    if ($id -le 0) { throw "No process id." }
    if ($beat.stoppedAt) {
      $stopped = ConvertTo-Time $beat.stoppedAt
      return @{ State = "stopped"; Key = "stopped $($stopped.ToString('o'))"; Minutes = ($now - $stopped).TotalMinutes }
    }
    if (($now - $at).TotalMinutes -gt $StaleMinutes) {
      # Still there but silent: it's frozen. A process that started at another time only got the same number later.
      $process = Get-Process -Id $id -ErrorAction SilentlyContinue
      $frozen = $process -and $process.ProcessName -eq "node" -and [Math]::Abs(([DateTimeOffset]$process.StartTime - $started).TotalMinutes) -lt 5
      return @{ State = $(if ($frozen) { "stuck" } else { "gone" }); Key = "gone $($at.ToString('o'))"; Minutes = ($now - $at).TotalMinutes }
    }
    if ($beat.tickStartedAt) {
      $tick = ConvertTo-Time $beat.tickStartedAt
      if (($now - $tick).TotalMinutes -gt $StuckMinutes) { return @{ State = "stuck"; Key = "stuck $($tick.ToString('o'))"; Minutes = ($now - $tick).TotalMinutes } }
    }
    return @{ State = "running"; Key = ""; Minutes = 0 }
  } catch { return @{ State = "unreadable"; Key = "unreadable"; Minutes = 0 } }
}

# --- what it remembers: the outage it last told you about, an alert still to show, and today's starts ---

$memory = @{ told = ""; unsent = ""; tries = 0; starts = @() }
try {
  $saved = Get-Content $MemoryFile -Raw -ErrorAction Stop | ConvertFrom-Json
  $today = (Get-Date).Date
  $memory.told = [string]$saved.told
  if ($Texts.ContainsKey([string]$saved.unsent)) { $memory.unsent = [string]$saved.unsent; $memory.tries = [int]$saved.tries }
  $memory.starts = @($saved.starts | Where-Object { $_ -and (ConvertTo-Time $_).LocalDateTime.Date -eq $today })
} catch { } # none yet, or broken: start over

function Save-Memory {
  $temporary = "$MemoryFile.tmp"
  [System.IO.File]::WriteAllText($temporary, (ConvertTo-Json $memory -Compress), (New-Object System.Text.UTF8Encoding $false))
  Move-Item -Force $temporary $MemoryFile
}

function Show-Unsent {
  $kind = $memory.unsent
  $env:DAWN_NOTIFY_TITLE = $Texts[$kind][0]
  $env:DAWN_NOTIFY_BODY = $Texts[$kind][1]
  $memory.tries++
  try {
    $said = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $Repo "scripts\notify.ps1")
    $shown = $LASTEXITCODE -eq 0
  } catch { $shown = $false; $said = $_.Exception.Message }
  Write-Log "alert $($kind): $(if ($shown) { 'shown' } else { "not shown, $said" })"
  if ($shown -or $memory.tries -ge $MaxTries) { $memory.unsent = ""; $memory.tries = 0 }
  Save-Memory
}

# Tells you once about each outage. Saved before it's shown, so a crash in between can't repeat it forever.
function Send-Alert([string]$kind, [string]$key) {
  if ($memory.told -eq $key) { return }
  $memory.told = $key
  $memory.unsent = $kind
  $memory.tries = 0
  Save-Memory
  Show-Unsent
}

# Whether an update is running (scripts/update.mjs): it stops and starts the worker itself.
function Test-Updating {
  $id = 0
  $text = Get-Content (Join-Path $Repo "data\update.lock") -Raw -ErrorAction SilentlyContinue
  return [int]::TryParse(("" + $text).Trim(), [ref]$id) -and $id -gt 0 -and [bool](Get-Process -Id $id -ErrorAction SilentlyContinue)
}

# --- one look ---

if (Test-Updating) { exit 0 }
$now = Get-State

if ($now.State -notin "running", "stopped") {
  $before = Get-Date
  Start-Sleep -Seconds $AgainSeconds
  # The PC slept during the wait, so this look would be a first one too. The next check starts over.
  if (((Get-Date) - $before).TotalSeconds -gt $AgainSeconds + 60) { exit 0 }
  if (Test-Updating) { exit 0 }
  $now = Get-State
}

if ($now.State -eq "running") {
  # Only the good news is still worth showing.
  if ($memory.unsent -and $memory.unsent -ne "back") { $memory.unsent = ""; $memory.tries = 0; Save-Memory }
  if ($memory.unsent) { Show-Unsent }
  elseif ($memory.told) { $memory.told = ""; Save-Memory }
  exit 0
}
if ($memory.unsent) { Show-Unsent }

if ($now.State -eq "stopped") {
  if ($now.Minutes -ge $ReminderHours * 60) { Send-Alert "reminder" $now.Key }
  exit 0
}
if ($now.State -ne "gone") { Send-Alert $now.State $now.Key; exit 0 }

# You asked it to stop when it had already ended (worker-task.ps1 -Stop).
if (Test-Path (Join-Path $Repo "data\worker.stop")) { exit 0 }

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task -and $task.State -eq "Running") {
  # It crashed, and worker-service.ps1 is waiting to start it again.
  if ($now.Minutes -ge $CrashingMinutes) { Send-Alert "crashing" $now.Key }
  exit 0
}

if ($memory.starts.Count -ge $MaxStarts) {
  Send-Alert "limit" "limit $((Get-Date).ToString('yyyy-MM-dd'))"
  exit 0
}

# Written down first, so whatever happens next, it counts.
$memory.starts = @($memory.starts) + (Get-Date).ToUniversalTime().ToString("o")
Save-Memory
Write-Log "the worker ended without being stopped; starting it ($($memory.starts.Count) of $MaxStarts today)"
$up = $false
try {
  $said = & (Join-Path $PSScriptRoot "worker-task.ps1") -Start -WaitSeconds $StartSeconds -StaySeconds $StaySeconds
  $up = $LASTEXITCODE -eq 0
} catch { $said = $_.Exception.Message }
if (-not $up) { Write-Log "it didn't start: $(($said | Select-Object -Last 2) -join ' | ')" }
Send-Alert $(if ($up) { "back" } else { "off" }) "start $($memory.starts[-1])"
exit 0
