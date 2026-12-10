# modules/device-debug/lib/winocr.ps1
# Đọc chữ trong 1 ảnh bằng OCR CÓ SẴN của Windows (Windows.Media.Ocr) — không cần cài thêm gì.
# In ra 1 dòng JSON: { ok, lang, langs, width, height, lines:[{ text, x, y, w, h, words:[{ text, x, y, w, h }] }] }
# Toạ độ là pixel của ẢNH GỐC (trùng toạ độ màn hình phone khi ảnh là screenshot gốc).
param([Parameter(Mandatory = $true)][string]$Path, [string]$Lang = '')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  function Wait-Op($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

  $langs = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
  # Ưu tiên: ngôn ngữ được yêu cầu -> tiếng Việt (nếu Windows đã cài gói OCR vi) -> ngôn ngữ của user.
  $want = @()
  if ($Lang) { $want += $Lang }
  $want += 'vi-VN', 'vi'
  $eng = $null
  foreach ($w in $want) {
    $hit = $langs | Where-Object { $_ -eq $w -or $_.StartsWith($w + '-') } | Select-Object -First 1
    if ($hit) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $hit)); if ($eng) { break } }
  }
  if (-not $eng) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if (-not $eng) { throw 'NO_OCR_LANGUAGE' }

  $file = Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
  $stream = Wait-Op ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $dec = Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bmp = Wait-Op ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $res = Wait-Op ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])

  $lines = @()
  foreach ($ln in $res.Lines) {
    $words = @(); $x1 = 1e9; $y1 = 1e9; $x2 = 0; $y2 = 0
    foreach ($wd in $ln.Words) {
      $r = $wd.BoundingRect
      $words += [ordered]@{ text = $wd.Text; x = [int][math]::Round($r.X); y = [int][math]::Round($r.Y); w = [int][math]::Round($r.Width); h = [int][math]::Round($r.Height) }
      if ($r.X -lt $x1) { $x1 = $r.X }; if ($r.Y -lt $y1) { $y1 = $r.Y }
      if ($r.X + $r.Width -gt $x2) { $x2 = $r.X + $r.Width }; if ($r.Y + $r.Height -gt $y2) { $y2 = $r.Y + $r.Height }
    }
    $lines += [ordered]@{ text = $ln.Text; x = [int][math]::Round($x1); y = [int][math]::Round($y1); w = [int][math]::Round($x2 - $x1); h = [int][math]::Round($y2 - $y1); words = $words }
  }
  $out = [ordered]@{ ok = $true; lang = $eng.RecognizerLanguage.LanguageTag; langs = $langs; width = [int]$bmp.PixelWidth; height = [int]$bmp.PixelHeight; lines = $lines }
  [Console]::Out.Write(($out | ConvertTo-Json -Depth 6 -Compress))
} catch {
  [Console]::Out.Write((@{ ok = $false; error = "$($_.Exception.Message)" } | ConvertTo-Json -Compress))
}
