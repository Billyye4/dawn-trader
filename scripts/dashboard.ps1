# Finds, stops or starts the dashboard, for scripts/update.mjs. By hand you'd
# use npm start and Ctrl+C.
#
#   no option   print who is using the port: "none", "dawn <pid>" or "other <pid> <name>"
#   -Stop       stop it, only if it's this folder's own dashboard, and close its
#               window if -Start opened it
#   -Start      open it in a window of its own
#
# "This folder's own" means a Node process running "next start" from this
# folder's packages. Anything else on the port, such as another copy of Dawn, a
# dev server or an unrelated program, is left alone.

param(
  [switch]$Stop,
  [switch]$Start,
  # Only tests change it.
  [int]$Port = 3000
)

$ErrorActionPreference = "Stop"
$WindowCommand = "title Dawn dashboard & npm.cmd start"
$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

function Get-Dashboard {
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $listener) { return @{ Kind = "none" } }
  $id = [int]$listener.OwningProcess
  $process = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
  $line = "" + $process.CommandLine
  $ours = $line.IndexOf("$Repo\node_modules\", [StringComparison]::OrdinalIgnoreCase) -ge 0
  if ($process.Name -eq "node.exe" -and $ours -and $line -match 'next\\dist\\bin\\next"?\s+start\b') { return @{ Kind = "dawn"; Id = $id } }
  return @{ Kind = "other"; Id = $id; Name = $process.Name }
}

# The window -Start opened for this process, or $null. A window you opened yourself never matches.
function Get-OwnWindow([int]$Id) {
  for ($i = 0; $i -lt 6 -and $Id; $i++) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$Id"
    if ($process.Name -eq "cmd.exe" -and ("" + $process.CommandLine).TrimEnd().EndsWith("/k $WindowCommand")) { return $Id }
    $Id = [int]$process.ParentProcessId
  }
  return $null
}

if ($Stop) {
  $now = Get-Dashboard
  if ($now.Kind -eq "none") { Write-Output "The dashboard isn't running."; exit 0 }
  if ($now.Kind -ne "dawn") { Write-Output "Port $Port is used by $($now.Name) (pid $($now.Id)), not this folder's dashboard. Left alone."; exit 1 }
  $window = Get-OwnWindow $now.Id
  Stop-Process -Id $now.Id -Force
  if ($window) { Stop-Process -Id $window -Force -ErrorAction SilentlyContinue }
  for ($i = 0; $i -lt 20; $i++) {
    if ((Get-Dashboard).Kind -eq "none") { Write-Output "The dashboard stopped."; exit 0 }
    Start-Sleep -Milliseconds 500
  }
  Write-Output "The dashboard is still running after 10 seconds."
  exit 1
}

if ($Start) {
  $env:PORT = "$Port"
  # /k keeps the window open if it stops, so the reason can be read.
  Start-Process -FilePath "cmd.exe" -ArgumentList "/k $WindowCommand" -WorkingDirectory $Repo
  Write-Output "Opened the dashboard's window."
  exit 0
}

$now = Get-Dashboard
Write-Output (("$($now.Kind) $($now.Id) $($now.Name)").Trim())
