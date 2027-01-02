param(
  [string]$InputDir = '',
  [string]$Out = '',
  [switch]$Check,
  [string]$Language = ''
)
# Local-only OCR through the Windows built-in Windows.Media.Ocr engine.
# ASCII-only source so Windows PowerShell 5.1 reads it correctly without a BOM.
$ErrorActionPreference = 'Stop'
function Write-JsonFile([string]$Path, $Object) {
  $json = $Object | ConvertTo-Json -Depth 8 -Compress
  [IO.File]::WriteAllText($Path, $json, (New-Object Text.UTF8Encoding($false)))
}
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.IRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  function Await($Operation, [Type]$ResultType) {
    $method = $asTaskGeneric.MakeGenericMethod($ResultType)
    $task = $method.Invoke($null, @($Operation))
    if (-not $task.Wait(30000)) { throw 'Windows OCR operation timed out' }
    $task.Result
  }
  $available = @()
  foreach ($item in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
    if ($item -and $item.LanguageTag) { $available += [string]$item.LanguageTag }
  }
  $chosen = ''
  if ($Language -and ($available -contains $Language)) { $chosen = $Language }
  if (-not $chosen) { $chosen = $available | Where-Object { $_ -match '^zh-Hans' } | Select-Object -First 1 }
  if (-not $chosen) { $chosen = $available | Where-Object { $_ -match '^zh' } | Select-Object -First 1 }

  if ($Check) {
    if (-not $chosen) {
      Write-JsonFile $Out @{ ok = $true; available = $false; reason = 'no_chinese_ocr_language'; languages = @($available) }
      exit 0
    }
    $langCheck = New-Object -TypeName Windows.Globalization.Language -ArgumentList $chosen
    $engineCheck = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langCheck)
    if ($null -eq $engineCheck) {
      Write-JsonFile $Out @{ ok = $true; available = $false; reason = 'ocr_engine_unavailable'; languages = @($available) }
      exit 0
    }
    Write-JsonFile $Out @{ ok = $true; available = $true; engine = 'windows-ocr'; language = $chosen; languages = @($available) }
    exit 0
  }

  if (-not $chosen) { throw 'No Chinese OCR recognizer is installed in Windows' }
  if (-not $InputDir -or -not (Test-Path -LiteralPath $InputDir)) { throw 'InputDir not found' }
  $lang = New-Object -TypeName Windows.Globalization.Language -ArgumentList $chosen
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
  if ($null -eq $engine) { throw 'Windows OCR engine could not be created' }

  $results = @()
  $files = @(Get-ChildItem -LiteralPath $InputDir -Filter '*.png' | Sort-Object Name)
  foreach ($item in $files) {
    $entry = @{ file = $item.Name; ok = $false; text = ''; lines = @() }
    try {
      $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($item.FullName)) ([Windows.Storage.StorageFile])
      $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      try {
        $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        try {
          $ocr = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
          $lines = @()
          foreach ($line in $ocr.Lines) {
            if ($line.Text) { $lines += [string]$line.Text }
          }
          $entry.ok = $true
          $entry.lines = @($lines)
          $entry.text = ($lines -join "`n")
        } finally {
          if ($bitmap) { $bitmap.Dispose() }
        }
      } finally {
        if ($stream) { $stream.Dispose() }
      }
    } catch {
      $entry.ok = $false
      $entry.error = $_.Exception.Message
    }
    $results += $entry
  }
  Write-JsonFile $Out @{ ok = $true; engine = 'windows-ocr'; language = $chosen; results = @($results) }
  exit 0
} catch {
  if ($Out) {
    try { Write-JsonFile $Out @{ ok = $false; code = 'ocr_windows_failed'; error = $_.Exception.Message } } catch { }
  }
  Write-Error $_.Exception.Message
  exit 1
}
