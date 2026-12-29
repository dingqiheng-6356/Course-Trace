param(
  [string]$Python = ''
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Target = Join-Path $Root '.runtime\asr'
if (-not $Python) {
  $Python = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'
}
if (-not (Test-Path -LiteralPath $Python)) {
  throw '找不到 DSH 捆绑的 Python；请用 -Python 指定带 pip 的 Python 3.10+。'
}
New-Item -ItemType Directory -Force -Path $Target | Out-Null
& $Python -m pip install --disable-pip-version-check --target $Target faster-whisper yt-dlp imageio-ffmpeg
if ($LASTEXITCODE -ne 0) { throw '安装本地转写依赖失败。' }
# faster-whisper 1.2 仍用旧的 PyAV open 参数；PyAV 19 已不接受它。
& $Python -m pip install --disable-pip-version-check --target $Target --upgrade --no-deps --only-binary=:all: av==16.1.0
if ($LASTEXITCODE -ne 0) { throw '安装本地转写依赖失败。' }
Write-Host '本地转写依赖已安装。第一次转写会下载所选的 faster-whisper 模型到 data\models。'
