# 검수 프로그램 아이콘(checker.ico, checker-256.png)을 그려서 만든다 — 한 번 실행해 결과를 저장소에 두고, 모양을 바꿀 때만 다시 실행한다.
#   powershell -NoProfile -ExecutionPolicy Bypass -File make-icon.ps1
# 모양: 짙은 남청색 둥근 사각형 + 흰 점검표(줄 3개) + 초록 확인(✓) 배지. 도로대장 시스템(청록)과 구별되는 색으로 한다.
Add-Type -AssemblyName System.Drawing
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function New-IconBitmap([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap 256, 256, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'; $g.InterpolationMode = 'HighQualityBicubic'; $g.PixelOffsetMode = 'HighQuality'
    $g.Clear([System.Drawing.Color]::Transparent)

    function RoundRect($x, $y, $w, $h, $r) {
        $p = New-Object System.Drawing.Drawing2D.GraphicsPath
        $p.AddArc($x, $y, $r, $r, 180, 90); $p.AddArc($x + $w - $r, $y, $r, $r, 270, 90)
        $p.AddArc($x + $w - $r, $y + $h - $r, $r, $r, 0, 90); $p.AddArc($x, $y + $h - $r, $r, $r, 90, 90); $p.CloseFigure()
        return $p
    }

    # 배경: 둥근 사각형 + 대각선 그라데이션
    $rect = New-Object System.Drawing.RectangleF 0, 0, 256, 256
    $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 18, 44, 96)), ([System.Drawing.Color]::FromArgb(255, 30, 118, 176)), 45.0
    $g.FillPath($bg, (RoundRect 8 8 240 240 52))

    # 점검표(흰 종이) + 줄
    $paper = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 246, 249, 252))
    $g.FillPath($paper, (RoundRect 58 36 128 168 18))
    $line = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 150, 176, 206)), 9
    $line.StartCap = 'Round'; $line.EndCap = 'Round'
    $g.DrawLine($line, 82, 76, 160, 76); $g.DrawLine($line, 82, 108, 160, 108); $g.DrawLine($line, 82, 140, 132, 140)

    # 확인 배지(초록 원 + 흰 체크)
    $ring = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 246, 249, 252))
    $g.FillEllipse($ring, 120, 128, 112, 112)
    $green = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 34, 170, 98))
    $g.FillEllipse($green, 128, 136, 96, 96)
    $check = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 15
    $check.StartCap = 'Round'; $check.EndCap = 'Round'; $check.LineJoin = 'Round'
    $g.DrawLines($check, [System.Drawing.PointF[]]@((New-Object System.Drawing.PointF 152, 186), (New-Object System.Drawing.PointF 170, 205), (New-Object System.Drawing.PointF 202, 164)))
    $g.Dispose()
    if ($size -eq 256) { return $bmp }
    $out = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g2 = [System.Drawing.Graphics]::FromImage($out)
    $g2.InterpolationMode = 'HighQualityBicubic'; $g2.SmoothingMode = 'AntiAlias'; $g2.PixelOffsetMode = 'HighQuality'
    $g2.DrawImage($bmp, 0, 0, $size, $size); $g2.Dispose(); $bmp.Dispose()
    return $out
}

# ICO 파일 조립: 크기별 PNG 를 그대로 담는다(Windows Vista 이후 지원)
$sizes = 16, 24, 32, 48, 64, 128, 256
$pngs = @()
foreach ($sz in $sizes) {
    $b = New-IconBitmap $sz
    $ms = New-Object System.IO.MemoryStream
    $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $pngs += , $ms.ToArray(); $b.Dispose(); $ms.Dispose()
}
$fs = [System.IO.File]::Create((Join-Path $here 'checker.ico'))
$bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz }))); $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
    $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([uint16]1); $bw.Write([uint16]32)
    $bw.Write([uint32]$pngs[$i].Length); $bw.Write([uint32]$offset)
    $offset += $pngs[$i].Length
}
foreach ($p in $pngs) { $bw.Write($p) }
$bw.Close(); $fs.Close()
$prev = New-IconBitmap 256; $prev.Save((Join-Path $here 'checker-256.png'), [System.Drawing.Imaging.ImageFormat]::Png); $prev.Dispose()
Write-Host "만듦: $(Join-Path $here 'checker.ico') ($((Get-Item (Join-Path $here 'checker.ico')).Length) bytes), checker-256.png"
