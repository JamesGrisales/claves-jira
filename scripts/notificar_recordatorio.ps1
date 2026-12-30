param(
  [string]$Title = "Recordatorio",
  [string]$Meta = "",
  [string]$Body = "",
  [string]$Kind = "recordatorio"
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Sonido claro del sistema (funciona aunque Chrome esté en otra pestaña o silenciado)
try {
  [System.Media.SystemSounds]::Exclamation.Play()
  [console]::Beep(880, 120)
  [console]::Beep(1175, 120)
  [console]::Beep(1319, 210)
} catch {}

# Color de la barra lateral izquierda según el tipo (igual que la tarjeta web)
$accent = if ($Kind -eq "reunion") {
  [System.Drawing.Color]::FromArgb(14, 165, 233)
} elseif ($Kind -eq "especial") {
  [System.Drawing.Color]::FromArgb(217, 119, 6)
} else {
  [System.Drawing.Color]::FromArgb(16, 185, 129)
}
$kindLabel = if ($Kind -eq "reunion") { "REUNION" } elseif ($Kind -eq "especial") { "FECHA ESPECIAL" } else { "RECORDATORIO" }

# Paleta OLED oscura fiel a la tarjeta de la app
$bgTop    = [System.Drawing.Color]::FromArgb(12, 16, 24)
$bgBot    = [System.Drawing.Color]::FromArgb(7, 10, 16)
$borderC  = [System.Drawing.Color]::FromArgb(36, 46, 64)
$fgMain   = [System.Drawing.Color]::FromArgb(248, 250, 252)
$fgMeta   = [System.Drawing.Color]::FromArgb(148, 163, 184)
$fgHeader = [System.Drawing.Color]::FromArgb(125, 145, 168)
$fgMuted  = [System.Drawing.Color]::FromArgb(100, 116, 139)

# Colores botón primario azul (igual que "Entendido" en la app)
$blueTop      = [System.Drawing.Color]::FromArgb(14, 165, 233)
$blueBot      = [System.Drawing.Color]::FromArgb(2, 132, 199)
$blueHoverTop = [System.Drawing.Color]::FromArgb(56, 189, 248)
$blueHoverBot = [System.Drawing.Color]::FromArgb(14, 165, 233)

# Colores botón secundario oscuro (igual que "Ver calendario" en la app)
$secBg      = [System.Drawing.Color]::FromArgb(17, 23, 35)
$secBgHover = [System.Drawing.Color]::FromArgb(28, 37, 54)
$secBorder  = [System.Drawing.Color]::FromArgb(42, 54, 74)

function New-RoundedPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $gp.AddArc($x, $y, $d, $d, 180, 90)
  $gp.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $gp.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $gp.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $gp.CloseFigure()
  return $gp
}

$W = 356
$H = if ($Body) { 164 } else { 142 }

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Size = New-Object System.Drawing.Size($W, $H)
$form.BackColor = $bgTop
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.Opacity = 0.0

# Habilitar doble buffer para pintura ultra fluida sin parpadeos
$propDB = $form.GetType().GetProperty("DoubleBuffered", [System.Reflection.BindingFlags]"Instance,NonPublic")
if ($propDB) { $propDB.SetValue($form, $true, $null) }

# Esquinas redondeadas reales en la ventana
$winPath = New-RoundedPath 0 0 $W $H 14
$form.Region = New-Object System.Drawing.Region($winPath)

$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($wa.Right - $W - 20), ($wa.Bottom - $H - 20))

# Barra de progreso regresiva (18 s)
$script:progress = 1.0
$script:okHover = $false
$script:openHover = $false

$form.Add_Paint({
  param($s, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

  # Fondo OLED oscuro
  $rect = New-Object System.Drawing.Rectangle(0, 0, $s.Width, $s.Height)
  $lgb = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $bgTop, $bgBot, 160)
  $g.FillRectangle($lgb, $rect)
  $lgb.Dispose()

  # Franja vertical izquierda del color de acento (5 px, igual que border-left: 5px en la app)
  $stripeBrush = New-Object System.Drawing.SolidBrush($accent)
  $g.FillRectangle($stripeBrush, 0, 0, 5, $s.Height)

  # Icono vectorial de campana dorada (estilo minimalista igual que la app)
  $bellGold = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(251, 191, 36))
  $bellDark = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(217, 119, 6))
  # Cúpula superior de la campana
  $g.FillEllipse($bellGold, 22, 16, 10, 10)
  # Base acampanada
  $bellPts = @(
    (New-Object System.Drawing.PointF(22, 21)),
    (New-Object System.Drawing.PointF(32, 21)),
    (New-Object System.Drawing.PointF(34, 27)),
    (New-Object System.Drawing.PointF(20, 27))
  )
  $g.FillPolygon($bellGold, $bellPts)
  # Badajo inferior
  $g.FillEllipse($bellDark, 25.5, 27.2, 3, 2.6)
  $bellGold.Dispose()
  $bellDark.Dispose()

  # Borde fino redondeado sutil
  $borderPath = New-RoundedPath 0.5 0.5 ($s.Width - 1.5) ($s.Height - 1.5) 14
  $pen = New-Object System.Drawing.Pen($borderC, 1.2)
  $g.DrawPath($pen, $borderPath)
  $pen.Dispose()
  $borderPath.Dispose()

  # Línea discreta de tiempo restante pegada abajo (2 px)
  $barTrackW = $s.Width - 5
  $barW = [int]($barTrackW * [Math]::Max(0.0, $script:progress))
  if ($barW -gt 0) {
    $progBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(145, $accent.R, $accent.G, $accent.B))
    $g.FillRectangle($progBrush, 5, $s.Height - 2, $barW, 2)
    $progBrush.Dispose()
  }
  $stripeBrush.Dispose()
})

# Etiqueta superior limpia (RECORDATORIO / REUNION / FECHA ESPECIAL)
$lblTag = New-Object System.Windows.Forms.Label
$lblTag.Text = $kindLabel
$lblTag.BackColor = [System.Drawing.Color]::Transparent
$lblTag.ForeColor = $fgHeader
$lblTag.Font = New-Object System.Drawing.Font("Segoe UI", 8.2, [System.Drawing.FontStyle]::Bold)
$lblTag.Location = New-Object System.Drawing.Point(39, 16)
$lblTag.Size = New-Object System.Drawing.Size(220, 16)
$form.Controls.Add($lblTag)

# Botón cerrar (X) discreto
$btnClose = New-Object System.Windows.Forms.Button
$btnClose.Text = "✕"
$btnClose.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnClose.FlatAppearance.BorderSize = 0
$btnClose.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(24, 32, 46)
$btnClose.ForeColor = $fgMuted
$btnClose.BackColor = $bgTop
$btnClose.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
$btnClose.Location = New-Object System.Drawing.Point(($W - 34), 10)
$btnClose.Size = New-Object System.Drawing.Size(24, 24)
$btnClose.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnClose.Add_Click({ $form.Close() })
$form.Controls.Add($btnClose)

# Título principal en blanco nítido
$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = $Title
$lblTitle.BackColor = [System.Drawing.Color]::Transparent
$lblTitle.ForeColor = $fgMain
$lblTitle.Font = New-Object System.Drawing.Font("Segoe UI", 11.5, [System.Drawing.FontStyle]::Bold)
$lblTitle.Location = New-Object System.Drawing.Point(20, 38)
$lblTitle.Size = New-Object System.Drawing.Size(($W - 36), 24)
$form.Controls.Add($lblTitle)

# Subtítulo hora / estado
$lblMeta = New-Object System.Windows.Forms.Label
$lblMeta.Text = $Meta
$lblMeta.BackColor = [System.Drawing.Color]::Transparent
$lblMeta.ForeColor = $fgMeta
$lblMeta.Font = New-Object System.Drawing.Font("Segoe UI", 9)
$lblMeta.Location = New-Object System.Drawing.Point(20, 62)
$lblMeta.Size = New-Object System.Drawing.Size(($W - 36), 19)
$form.Controls.Add($lblMeta)

# Descripción corta opcional
if ($Body) {
  $lblBody = New-Object System.Windows.Forms.Label
  $lblBody.Text = $Body
  $lblBody.BackColor = [System.Drawing.Color]::Transparent
  $lblBody.ForeColor = $fgMuted
  $lblBody.Font = New-Object System.Drawing.Font("Segoe UI", 8.5)
  $lblBody.Location = New-Object System.Drawing.Point(20, 83)
  $lblBody.Size = New-Object System.Drawing.Size(($W - 36), 18)
  $form.Controls.Add($lblBody)
}

$btnY = $H - 44

# Botón primario "Entendido" (píldora azul vibrante como en la app)
$btnOk = New-Object System.Windows.Forms.Panel
$btnOk.Location = New-Object System.Drawing.Point(20, $btnY)
$btnOk.Size = New-Object System.Drawing.Size(96, 30)
$btnOk.BackColor = [System.Drawing.Color]::Transparent
$btnOk.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnOk.Add_Paint({
  param($s, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $p = New-RoundedPath 0.5 0.5 ($s.Width - 1.5) ($s.Height - 1.5) 9
  $c1 = if ($script:okHover) { $blueHoverTop } else { $blueTop }
  $c2 = if ($script:okHover) { $blueHoverBot } else { $blueBot }
  $br = New-Object System.Drawing.Drawing2D.LinearGradientBrush((New-Object System.Drawing.Rectangle(0, 0, $s.Width, $s.Height)), $c1, $c2, 90)
  $g.FillPath($br, $p)
  $br.Dispose()
  $p.Dispose()
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $f = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
  $tb = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
  $g.DrawString("Entendido", $f, $tb, (New-Object System.Drawing.RectangleF(0, 0, $s.Width, $s.Height)), $sf)
  $tb.Dispose(); $f.Dispose(); $sf.Dispose()
})
$btnOk.Add_MouseEnter({ $script:okHover = $true; $btnOk.Invalidate() })
$btnOk.Add_MouseLeave({ $script:okHover = $false; $btnOk.Invalidate() })
$btnOk.Add_Click({ $form.Close() })
$form.Controls.Add($btnOk)

# Botón secundario "Ver calendario" (píldora oscura con borde sutil como en la app)
$btnOpen = New-Object System.Windows.Forms.Panel
$btnOpen.Location = New-Object System.Drawing.Point(124, $btnY)
$btnOpen.Size = New-Object System.Drawing.Size(118, 30)
$btnOpen.BackColor = [System.Drawing.Color]::Transparent
$btnOpen.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnOpen.Add_Paint({
  param($s, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $p = New-RoundedPath 0.5 0.5 ($s.Width - 1.5) ($s.Height - 1.5) 9
  $bg = if ($script:openHover) { $secBgHover } else { $secBg }
  $br = New-Object System.Drawing.SolidBrush($bg)
  $g.FillPath($br, $p)
  $br.Dispose()
  $pen = New-Object System.Drawing.Pen($secBorder, 1)
  $g.DrawPath($pen, $p)
  $pen.Dispose()
  $p.Dispose()
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
  $f = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
  $tb = New-Object System.Drawing.SolidBrush($fgMain)
  $g.DrawString("Ver calendario", $f, $tb, (New-Object System.Drawing.RectangleF(0, 0, $s.Width, $s.Height)), $sf)
  $tb.Dispose(); $f.Dispose(); $sf.Dispose()
})
$btnOpen.Add_MouseEnter({ $script:openHover = $true; $btnOpen.Invalidate() })
$btnOpen.Add_MouseLeave({ $script:openHover = $false; $btnOpen.Invalidate() })
$btnOpen.Add_Click({
  try { Start-Process "http://localhost:5050/calendario" } catch {}
  $form.Close()
})
$form.Controls.Add($btnOpen)

# Animación suave de entrada (fade-in) + barra discreta de 18 s
$script:elapsed = 0
$totalMs = 18000
$animTimer = New-Object System.Windows.Forms.Timer
$animTimer.Interval = 60
$animTimer.Add_Tick({
  if ($form.Opacity -lt 0.98) {
    $form.Opacity = [Math]::Min(0.98, $form.Opacity + 0.16)
  }
  $script:elapsed += 60
  $script:progress = 1.0 - ($script:elapsed / $totalMs)
  if ($script:elapsed % 180 -eq 0) { $form.Invalidate() }
  if ($script:elapsed -ge $totalMs) {
    $animTimer.Stop()
    $form.Close()
  }
})
$animTimer.Start()

[void]$form.ShowDialog()
$animTimer.Dispose()
$form.Dispose()
