param(
  [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Data = Join-Path $Root 'data'
$RuntimeFile = Join-Path $Data 'runtime.json'
$LogFile = Join-Path $Data 'launcher.log'
function Write-LauncherLog([string]$Message) {
  try {
    New-Item -ItemType Directory -Force -Path $Data | Out-Null
    Add-Content -LiteralPath $LogFile -Encoding UTF8 -Value ("[{0}] {1}" -f (Get-Date -Format o), $Message)
  } catch {}
}
function Get-Health([int]$Port) {
  try {
    $health = Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/health" -f $Port) -TimeoutSec 1
    if ($health.ok -and $health.app -eq 'coursetrace') { return $true }
  } catch {}
  return $false
}
function Get-Runtime {
  try {
    if (Test-Path -LiteralPath $RuntimeFile) {
      return Get-Content -LiteralPath $RuntimeFile -Raw -Encoding UTF8 | ConvertFrom-Json
    }
  } catch {}
  return $null
}
function Open-Console([string]$Url) {
  if (-not $NoBrowser) { Start-Process $Url }
}
try {
  $runtime = Get-Runtime
  if ($runtime -and $runtime.port -and (Get-Health ([int]$runtime.port))) {
    Write-LauncherLog "reuse existing service pid=$($runtime.pid) port=$($runtime.port)"
    Open-Console ([string]$runtime.url)
    exit 0
  }

  $node = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
  if (-not (Test-Path -LiteralPath $node)) {
    $found = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($found) { $node = $found.Source }
  }
  if (-not (Test-Path -LiteralPath $node)) { throw '找不到 Node 运行时，无法启动 CourseTrace。' }
  $entry = Join-Path $Root 'bin\coursetrace.mjs'
  if (-not (Test-Path -LiteralPath $entry)) { throw '找不到 CourseTrace 后台入口。' }
  Start-Process -FilePath $node -ArgumentList ('"{0}"' -f $entry) -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
  Write-LauncherLog "started hidden backend using $node"

  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 350
    $runtime = Get-Runtime
    if ($runtime -and $runtime.port -and (Get-Health ([int]$runtime.port))) {
      Write-LauncherLog "service ready pid=$($runtime.pid) port=$($runtime.port)"
      Open-Console ([string]$runtime.url)
      exit 0
    }
  }
  throw '后台服务未能在 30 秒内就绪，请查看 data\startup-error.log 和 data\launcher.log。'
} catch {
  Write-LauncherLog "launch failed: $($_.Exception.Message)"
  if (-not $NoBrowser -and [Environment]::UserInteractive) {
    try {
      Add-Type -AssemblyName System.Windows.Forms
      [System.Windows.Forms.MessageBox]::Show("CourseTrace 启动失败：`n$($_.Exception.Message)", 'CourseTrace', 'OK', 'Error') | Out-Null
    } catch {}
  }
  exit 1
}
