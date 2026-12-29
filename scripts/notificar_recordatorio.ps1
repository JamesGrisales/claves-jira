param(
  [string]$Title = "Recordatorio",
  [string]$Meta = "",
  [string]$Body = "",
  [string]$Kind = "recordatorio"
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Sonido agradable y claro del sistema (funciona aunque Chrome esté en otra pestaña o silenciado)
try {
  [System.Media.SystemSounds]::Exclamation.Play()
  [console]::Beep(880, 120)
  [console]::Beep(1175, 120)
  [console]::Beep(1319, 210)
} catch {}

$accent = if ($Kind -eq "reunion") {
  [System.Drawing.Color]::FromArgb(56, 189, 248)
} elseif ($Kind -eq "especial") {
  [System.Drawing.Color]::FromArgb(245, 158, 11)
} else {
  [System.Drawing.Color]::FromArgb(16, 185, 129)
}
$accentSoft = if ($Kind -eq "reunion") {
  [System.Drawing.Color]::FromArgb(18, 52, 82)
} elseif ($Kind -eq "especial") {
  [System.Drawing.Color]::FromArgb(68, 46, 14)
} else {
  [System.Drawing.Color]::FromArgb(14, 58, 46)
}
$kindLabel = if ($Kind -eq "reunion") { "REUNION" } elseif ($Kind -eq "especial") { "FECHA ESPECIAL" } else { "RECORDATORIO" }

$bgTop  = [System.Drawing.Color]::FromArgb(13, 20, 36)
$bgBot  = [System.Drawing.Color]::FromArgb(8, 12, 22)
$fgMain = [System.Drawing.Color]::FromArgb(248, 250, 252)
$fgSub  = [System.Drawing.Color]::FromArgb(148, 163, 184)
$fgMuted = [System.Drawing.Color]::FromArgb(100, 116, 139)

function New-RoundedPath([int]$x, [int]$y, [int]$w, [int]$h, [int]$r) {
  $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $gp.AddArc($x, $y, $d, $d, 180, 90)
  $gp.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $gp.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $gp.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $gp.CloseFigure()
  return $gp
}

$W = 400
$H = if ($Body) { 166 } else { 146 }

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Size = New-Object System.Drawing.Size($W, $H)
$form.BackColor = $bgTop
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.Opacity = 0.0

# Esquinas redondeadas reales en la ventana
$winPath = New-RoundedPath 0 0 $W $H 16
$form.Region = New-Object System.Drawing.Region($winPath)

$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($wa.Right - $W - 20), ($wa.Bottom - $H - 20))

# Barra de progreso regresiva (18 s)
$script:progress = 1.0

$form.Add_Paint({
  param($s, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

  # Fondo degradado oscuro elegante
  $rect = New-Object System.Drawing.Rectangle(0, 0, $s.Width, $s.Height)
  $lgb = New-Object System.Drawing.Drawing2D.LinearGradientBrush($rect, $bgTop, $bgBot, 135)
  $g.FillRectangle($lgb, $rect)
  $lgb.Dispose()

  # Brillo superior sutil del color de acento
  $glowRect = New-Object System.Drawing.Rectangle(0, 0, $s.Width, 3)
  $glowBrush = New-Object System.Drawing.SolidBrush($accent)
  $g.FillRectangle($glowBrush, $glowRect)

  # Píldora redondeada del encabezado (BOVEDA JIRA • RECORDATORIO)
  $pillPath = New-RoundedPath 18 14 218 22 10
  $pillBrush = New-Object System.Drawing.SolidBrush($accentSoft)
  $g.FillPath($pillBrush, $pillPath)
  $pillBrush.Dispose()
  $pillPath.Dispose()

  # Punto luminoso en la píldora
  $g.FillEllipse($glowBrush, 27, 21, 8, 8)

  # Borde redondeado fino de la tarjeta
  $borderPath = New-RoundedPath 1 1 ($s.Width - 3) ($s.Height - 3) 15
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(140, $accent.R, $accent.G, $accent.B), 1.6)
  $g.DrawPath($pen, $borderPath)
  $pen.Dispose()
  $borderPath.Dispose()

  # Barra inferior de tiempo restante
  $barW = [int](($s.Width - 36) * [Math]::Max(0.0, $script:progress))
  $trackBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(30, 41, 59))
  $g.FillRectangle($trackBrush, 18, $s.Height - 10, $s.Width - 36, 3)
  $trackBrush.Dispose()
  if ($barW -gt 0) {
    $g.FillRectangle($glowBrush, 18, $s.Height - 10, $barW, 3)
  }
  $glowBrush.Dispose()
})

# Texto de la píldora superior
$lblTag = New-Object System.Windows.Forms.Label
$lblTag.Text = "BOVEDA JIRA  •  " + $kindLabel
$lblTag.BackColor = [System.Drawing.Color]::Transparent
$lblTag.ForeColor = $accent
$lblTag.Font = New-Object System.Drawing.Font("Segoe UI", 8, [System.Drawing.FontStyle]::Bold)
$lblTag.Location = New-Object System.Drawing.Point(40, 18)
$lblTag.Size = New-Object System.Drawing.Size(192, 16)
$form.Controls.Add($lblTag)

# Botón cerrar (X) limpio
$btnClose = New-Object System.Windows.Forms.Button
$btnClose.Text = "✕"
$btnClose.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnClose.FlatAppearance.BorderSize = 0
$btnClose.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(30, 41, 59)
$btnClose.ForeColor = $fgSub
$btnClose.BackColor = $bgTop
$btnClose.Font = New-Object System.Drawing.Font("Segoe UI", 9.5, [System.Drawing.FontStyle]::Bold)
$btnClose.Location = New-Object System.Drawing.Point(($W - 38), 11)
$btnClose.Size = New-Object System.Drawing.Size(26, 26)
$btnClose.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnClose.Add_Click({ $form.Close() })
$form.Controls.Add($btnClose)

# Título principal
$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = $Title
$lblTitle.BackColor = [System.Drawing.Color]::Transparent
$lblTitle.ForeColor = $fgMain
$lblTitle.Font = New-Object System.Drawing.Font("Segoe UI", 12.5, [System.Drawing.FontStyle]::Bold)
$lblTitle.Location = New-Object System.Drawing.Point(18, 44)
$lblTitle.Size = New-Object System.Drawing.Size(($W - 36), 26)
$form.Controls.Add($lblTitle)

# Hora / Meta
$lblMeta = New-Object System.Windows.Forms.Label
$lblMeta.Text = $Meta
$lblMeta.BackColor = [System.Drawing.Color]::Transparent
$lblMeta.ForeColor = $fgSub
$lblMeta.Font = New-Object System.Drawing.Font("Segoe UI", 9.5)
$lblMeta.Location = New-Object System.Drawing.Point(18, 72)
$lblMeta.Size = New-Object System.Drawing.Size(($W - 36), 20)
$form.Controls.Add($lblMeta)

# Descripción corta opcional
if ($Body) {
  $lblBody = New-Object System.Windows.Forms.Label
  $lblBody.Text = $Body
  $lblBody.BackColor = [System.Drawing.Color]::Transparent
  $lblBody.ForeColor = $fgMuted
  $lblBody.Font = New-Object System.Drawing.Font("Segoe UI", 8.5)
  $lblBody.Location = New-Object System.Drawing.Point(18, 94)
  $lblBody.Size = New-Object System.Drawing.Size(($W - 36), 20)
  $form.Controls.Add($lblBody)
}

$btnY = $H - 46

# Botón primario Entendido (con esquinas redondeadas)
$btnOk = New-Object System.Windows.Forms.Button
$btnOk.Text = "✓  Entendido"
$btnOk.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnOk.FlatAppearance.BorderSize = 0
$btnOk.BackColor = $accent
$btnOk.ForeColor = [System.Drawing.Color]::FromArgb(4, 14, 24)
$btnOk.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
$btnOk.Location = New-Object System.Drawing.Point(18, $btnY)
$btnOk.Size = New-Object System.Drawing.Size(118, 28)
$btnOk.Region = New-Object System.Drawing.Region((New-RoundedPath 0 0 118 28 8))
$btnOk.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnOk.Add_Click({ $form.Close() })
$form.Controls.Add($btnOk)

# Botón secundario Abrir Calendario
$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Text = "Ver calendario"
$btnOpen.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnOpen.FlatAppearance.BorderSize = 1
$btnOpen.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(51, 65, 85)
$btnOpen.FlatAppearance.MouseOverBackColor = [System.Drawing.Color]::FromArgb(30, 41, 59)
$btnOpen.BackColor = [System.Drawing.Color]::FromArgb(18, 27, 46)
$btnOpen.ForeColor = $fgMain
$btnOpen.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
$btnOpen.Location = New-Object System.Drawing.Point(144, $btnY)
$btnOpen.Size = New-Object System.Drawing.Size(124, 28)
$btnOpen.Region = New-Object System.Drawing.Region((New-RoundedPath 0 0 124 28 8))
$btnOpen.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnOpen.Add_Click({
  try { Start-Process "http://localhost:5050/calendario" } catch {}
  $form.Close()
})
$form.Controls.Add($btnOpen)

# Animación suave de entrada (fade-in) + barra de progreso de 18 s
$script:elapsed = 0
$totalMs = 18000
$animTimer = New-Object System.Windows.Forms.Timer
$animTimer.Interval = 60
$animTimer.Add_Tick({
  if ($form.Opacity -lt 0.97) {
    $form.Opacity = [Math]::Min(0.97, $form.Opacity + 0.14)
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
