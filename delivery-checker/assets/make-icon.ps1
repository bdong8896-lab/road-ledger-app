# 검수 프로그램 아이콘(checker.ico, checker-256.png)을 그려서 만든다 — 한 번 실행해 결과를 저장소에 두고, 모양을 바꿀 때만 다시 실행한다.
#   powershell -NoProfile -ExecutionPolicy Bypass -File make-icon.ps1
# 모양: 짙은 남청색 둥근 사각형 위를 지나가는 도로(밝은 포장면 + 노란 중앙선)와, 그 도로가 검사를 통과했다는 초록 확인(체크) 도장.
#   문서+체크 모양은 어느 검사 프로그램에나 있어서 버리고, 이 프로그램이 다루는 대상(도로)을 그렸다. 작은 크기(16~32px)에서도 곡선 도로와 초록 도장이 읽히게 단순하게 둔다.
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
    function Pt($x, $y) { return (New-Object System.Drawing.PointF $x, $y) }

    # 바탕: 둥근 사각형 + 대각선 그라데이션(위 짙은 남색 -> 아래 청색)
    $tile = RoundRect 8 8 240 240 56
    $rect = New-Object System.Drawing.RectangleF 0, 0, 256, 256
    $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.Color]::FromArgb(255, 14, 32, 68)), ([System.Drawing.Color]::FromArgb(255, 28, 98, 160)), 60.0
    $g.FillPath($bg, $tile)

    # 도로: 바탕 밖으로 이어지는 S자 곡선. 포장면(밝은 회청색) 위에 노란 점선 중앙선
    $g.SetClip($tile)
    $road = New-Object System.Drawing.Drawing2D.GraphicsPath
    $road.AddBezier((Pt 58 290), (Pt 58 150), (Pt 190 170), (Pt 190 -40))
    $edge = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 214, 224, 238)), 58
    $edge.LineJoin = 'Round'; $g.DrawPath($edge, $road)
    $face = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 236, 241, 248)), 50
    $g.DrawPath($face, $road)
    $mid = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 245, 180, 50)), 7
    $mid.DashPattern = [single[]](3.2, 2.6); $mid.DashCap = 'Round'
    $g.DrawPath($mid, $road)
    $g.ResetClip()

    # 확인 도장(초록 원 + 흰 테두리 + 흰 체크) - 도로가 지나가지 않는 오른쪽 아래
    $ring = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 246, 249, 252))
    $g.FillEllipse($ring, 128, 128, 116, 116)
    $green = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 30, 168, 96))
    $g.FillEllipse($green, 137, 137, 98, 98)
    $check = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 15
    $check.StartCap = 'Round'; $check.EndCap = 'Round'; $check.LineJoin = 'Round'
    $g.DrawLines($check, [System.Drawing.PointF[]]@((Pt 160 189), (Pt 180 209), (Pt 214 166)))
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
