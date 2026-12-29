param(
  [string]$Desktop = ''
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath('Desktop') }
$Launcher = Join-Path $Root 'launch.ps1'
$Icon = Join-Path $Root 'assets\coursetrace.ico'
$Target = Join-Path $Desktop 'CourseTrace.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($Target)
$shortcut.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Launcher`""
$shortcut.WorkingDirectory = $Root
$shortcut.Description = 'CourseTrace 本地课程助手'
if (Test-Path -LiteralPath $Icon) { $shortcut.IconLocation = "$Icon,0" } else { $shortcut.IconLocation = "$env:SystemRoot\System32\shell32.dll,220" }
$shortcut.Save()
[pscustomobject]@{ Shortcut = $Target; Launcher = $Launcher; Exists = (Test-Path -LiteralPath $Target) } | Format-List
