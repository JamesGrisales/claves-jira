param(
  [Parameter(Mandatory=$true)][string]$ImagePath
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
Add-Type -AssemblyName System.Drawing

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  try {
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
  } catch {
    $inner = $_.Exception
    while ($inner.InnerException) { $inner = $inner.InnerException }
    throw $inner.Message
  }
}

[Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

$fullPath = (Resolve-Path -LiteralPath $ImagePath).Path

# Escalar x2 si la imagen es pequeña para maximizar precisión OCR en tablas de Excel
$origImg = [System.Drawing.Image]::FromFile($fullPath)
$scale = 1
if ($origImg.Width -lt 1400) { $scale = 2 }
$newW = [int]($origImg.Width * $scale)
$newH = [int]($origImg.Height * $scale)
$bmp = New-Object System.Drawing.Bitmap($newW, $newH)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($origImg, 0, 0, $newW, $newH)
$g.Dispose()
$origImg.Dispose()

$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$bytes = $ms.ToArray()
$ms.Dispose()

$ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
$writer = New-Object Windows.Storage.Streams.DataWriter($ras.GetOutputStreamAt(0))
$writer.WriteBytes($bytes)
$storeOp = $writer.StoreAsync()
$storeTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0].MakeGenericMethod([uint32]).Invoke($null, @($storeOp))
$storeTask.Wait(-1) | Out-Null
$writer.DetachStream() | Out-Null
$writer.Dispose()
$ras.Seek(0)

$decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = $null
$langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$esLang = $langs | Where-Object { $_.LanguageTag -like 'es*' } | Select-Object -First 1
if ($esLang) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($esLang)
}
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (-not $engine) {
  throw "No hay idioma OCR disponible en Windows."
}

$ocrResult = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

$linesOut = @()
foreach ($line in $ocrResult.Lines) {
  $wordsOut = @()
  $minY = 999999; $minX = 999999; $maxH = 0
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    if ($r.Y -lt $minY) { $minY = $r.Y }
    if ($r.X -lt $minX) { $minX = $r.X }
    if ($r.Height -gt $maxH) { $maxH = $r.Height }
    $wordsOut += [PSCustomObject]@{
      text = $w.Text
      x = [Math]::Round($r.X, 1)
      y = [Math]::Round($r.Y, 1)
      w = [Math]::Round($r.Width, 1)
      h = [Math]::Round($r.Height, 1)
    }
  }
  $linesOut += [PSCustomObject]@{
    text = $line.Text
    x = [Math]::Round($minX, 1)
    y = [Math]::Round($minY, 1)
    h = [Math]::Round($maxH, 1)
    words = $wordsOut
  }
}

$ras.Dispose()

$payload = [PSCustomObject]@{
  ok = $true
  text = $ocrResult.Text
  lines = $linesOut
}

$payload | ConvertTo-Json -Depth 5 -Compress
