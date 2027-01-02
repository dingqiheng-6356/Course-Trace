param(
  [string]$Python = '',
  [switch]$WithRapidOcr
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$Target = Join-Path $Root '.runtime\vision'
if (-not $Python) {
  $candidates = @()
  $candidates += (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe')
  foreach ($name in @('python', 'python3')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $candidates += $cmd.Source }
  }
  $Python = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
}
if (-not $Python -or -not (Test-Path -LiteralPath $Python)) {
  throw '找不到带 pip 的 Python 3.10+；请用 -Python 指定 python.exe 路径。'
}
New-Item -ItemType Directory -Force -Path $Target | Out-Null
# 画面采集只需要 yt-dlp 取低分辨率视频、imageio-ffmpeg 自带的 ffmpeg 抽帧。
& $Python -m pip install --disable-pip-version-check --target $Target yt-dlp imageio-ffmpeg
if ($LASTEXITCODE -ne 0) { throw '安装画面采集依赖失败。' }
if ($WithRapidOcr) {
  # 可选：安装本地 RapidOCR（onnxruntime）；未安装时 Windows 10/11 会使用系统内置文字识别。
  & $Python -m pip install --disable-pip-version-check --target $Target rapidocr_onnxruntime
  if ($LASTEXITCODE -ne 0) { throw '安装 RapidOCR 失败。' }
}
Write-Host '画面理解依赖已安装到 .runtime\vision。Windows 10/11 默认使用系统内置文字识别；如需本地 RapidOCR，可加 -WithRapidOcr 重新运行。'
