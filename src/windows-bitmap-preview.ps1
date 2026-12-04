$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Drawing

$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
$source = [IO.File]::Open($request.filename, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
try {
    $bitmap = [Drawing.Image]::FromStream($source, $false, $false)
    try {
        if ($bitmap.Width -ne $request.width -or $bitmap.Height -ne $request.height) {
            throw 'BMP 图片在读取期间发生变化。'
        }

        if ($null -ne $request.region) {
            $region = $request.region
            $bounds = [Drawing.Rectangle]::new($region.x, $region.y, $region.width, $region.height)
            $view = ([Drawing.Bitmap]$bitmap).Clone($bounds, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
            $format = [Drawing.Imaging.ImageFormat]::Png
        } else {
            $scale = [Math]::Min(1.0, $request.maxPreviewSide / [Math]::Max($bitmap.Width, $bitmap.Height))
            $width = [Math]::Max(1, [int][Math]::Round($bitmap.Width * $scale))
            $height = [Math]::Max(1, [int][Math]::Round($bitmap.Height * $scale))
            $view = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
            try {
                $graphics = [Drawing.Graphics]::FromImage($view)
                try {
                    $graphics.Clear([Drawing.Color]::White)
                    $graphics.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $graphics.DrawImage($bitmap, [Drawing.Rectangle]::new(0, 0, $width, $height))
                } finally { $graphics.Dispose() }
            } catch {
                $view.Dispose()
                throw
            }
            $format = [Drawing.Imaging.ImageFormat]::Jpeg
        }

        try {
            $output = [IO.MemoryStream]::new()
            try {
                $view.Save($output, $format)
                $result = @{
                    width = $view.Width
                    height = $view.Height
                    data = [Convert]::ToBase64String($output.ToArray())
                }
                [Console]::Out.Write(($result | ConvertTo-Json -Compress))
            } finally { $output.Dispose() }
        } finally { $view.Dispose() }
    } finally { $bitmap.Dispose() }
} finally { $source.Dispose() }
