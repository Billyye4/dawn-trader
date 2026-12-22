# Shows one Windows notification. Dawn's worker, the Settings test button and
# worker-service.ps1 run it; you don't need to run it yourself.
#
# The text comes in through DAWN_NOTIFY_TITLE and DAWN_NOTIFY_BODY and goes in
# as text nodes, so nothing in it can act as a command or as markup.
#
# It needs Windows PowerShell 5.1 (powershell.exe), which every Windows 10 and
# 11 has. Windows shows "Windows PowerShell" as the sender, because Dawn isn't
# an installed app until phase 6.
#
# Exit codes: 0 handed to Windows, 3 notifications are turned off in Windows,
# 1 anything else.

$ErrorActionPreference = "Stop"
try {
  $title = $env:DAWN_NOTIFY_TITLE
  $body = $env:DAWN_NOTIFY_BODY
  if (-not $title -or -not $body) { throw "The title and body are both needed." }

  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
  [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]
  $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $lines = $xml.GetElementsByTagName("text")
  [void]$lines.Item(0).AppendChild($xml.CreateTextNode($title))
  [void]$lines.Item(1).AppendChild($xml.CreateTextNode($body))

  # Windows PowerShell's own registered app id: a notification needs one that's installed.
  $app = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app)
  $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
  # Windows sometimes gives no answer here; only a clear "Disabled..." counts as off.
  $setting = ""
  try { $setting = [string]$notifier.Setting } catch { }
  if ($setting -like "Disabled*") {
    Write-Output "Notifications are turned off in Windows ($setting)."
    exit 3
  }
  $notifier.Show($toast)
  Start-Sleep -Milliseconds 500 # let Windows take it before this process ends
  Write-Output "shown"
  exit 0
} catch {
  Write-Output "The notification couldn't be shown: $($_.Exception.Message)"
  exit 1
}
