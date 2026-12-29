param(
  [string]$Title = "Recordatorio",
  [string]$Meta = "",
  [string]$Body = "",
  [string]$Kind = "recordatorio"
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Sonido nativo de Windows (siempre suena incluso si Chrome está silenciado o en otra ventana)
try {
  [System.Media.SystemSounds]::Exclamation.Play()
  [console]::Beep(880, 140)
  [console]::Beep(1175, 140)
  [console]::Beep(1319, 220)
} catch {}

$accent = if ($Kind -eq "reunion") {
  [System.Drawing.Color]::FromArgb(56, 189, 248)
} elseif ($Kind -eq "especial") {
  [System.Drawing.Color]::FromArgb(245, 158, 11)
} else {
  [System.Drawing.Color]::FromArgb(16, 185, 129)
}

$bgDark = [System.Drawing.Color]::FromArgb(11, 17, 30)
$fgMain = [System.Drawing.Color]::FromArgb(248, 250, 252)
$fgSub  = [System.Drawing.Color]::FromArgb(148, 163, 184)

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Size = New-Object System.Drawing.Size(370, 134)
$form.BackColor = $bgDark
$form.TopMost = $true
$form.ShowInTaskbar = $false

$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($wa.Right - $form.Width - 18), ($wa.Bottom - $form.Height - 18))

# Borde exterior fino
$form.Add_Paint({
  param($s, $e)
  $pen = New-Object System.Drawing.Pen($accent, 2)
  $e.Graphics.DrawRectangle($pen, 1, 1, $s.Width - 2, $s.Height - 2)
  $pen.Dispose()
})

# Franja lateral de color
$bar = New-Object System.Windows.Forms.Panel
$bar.BackColor = $accent
$bar.Location = New-Object System.Drawing.Point(0, 0)
$bar.Size = New-Object System.Drawing.Size(6, $form.Height)
$form.Controls.Add($bar)

# Etiqueta superior
$lblTag = New-Object System.Windows.Forms.Label
$lblTag.Text = "BOVEDA JIRA  •  " + $Kind.ToUpper()
$lblTag.ForeColor = $accent
$lblTag.Font = New-Object System.Drawing.Font("Segoe UI", 8.5, [System.Drawing.FontStyle]::Bold)
$lblTag.Location = New-Object System.Drawing.Point(18, 12)
$lblTag.Size = New-Object System.Drawing.Size(300, 18)
$form.Controls.Add($lblTag)

# Botón cerrar (X)
$btnClose = New-Object System.Windows.Forms.Button
$btnClose.Text = "X"
$btnClose.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnClose.FlatAppearance.BorderSize = 0
$btnClose.ForeColor = $fgSub
$btnClose.BackColor = $bgDark
$btnClose.Font = New-Object System.Drawing.Font("Segoe UI", 9, [System.Drawing.FontStyle]::Bold)
$btnClose.Location = New-Object System.Drawing.Point(334, 8)
$btnClose.Size = New-Object System.Drawing.Size(26, 24)
$btnClose.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnClose.Add_Click({ $form.Close() })
$form.Controls.Add($btnClose)

# Título principal
$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = $Title
$lblTitle.ForeColor = $fgMain
$lblTitle.Font = New-Object System.Drawing.Font("Segoe UI", 12, [System.Drawing.FontStyle]::Bold)
$lblTitle.Location = New-Object System.Drawing.Point(18, 34)
$lblTitle.Size = New-Object System.Drawing.Size(336, 26)
$form.Controls.Add($lblTitle)

# Hora / Meta
$lblMeta = New-Object System.Windows.Forms.Label
$lblMeta.Text = $Meta
$lblMeta.ForeColor = $fgSub
$lblMeta.Font = New-Object System.Drawing.Font("Segoe UI", 9.5)
$lblMeta.Location = New-Object System.Drawing.Point(18, 62)
$lblMeta.Size = New-Object System.Drawing.Size(336, 20)
$form.Controls.Add($lblMeta)

# Descripción corta opcional
if ($Body) {
  $lblBody = New-Object System.Windows.Forms.Label
  $lblBody.Text = $Body
  $lblBody.ForeColor = $fgSub
  $lblBody.Font = New-Object System.Drawing.Font("Segoe UI", 8.5)
  $lblBody.Location = New-Object System.Drawing.Point(18, 82)
  $lblBody.Size = New-Object System.Drawing.Size(336, 18)
  $form.Controls.Add($lblBody)
}

# Botón Abrir / Entendido
$btnOk = New-Object System.Windows.Forms.Button
$btnOk.Text = "Entendido"
$btnOk.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnOk.FlatAppearance.BorderSize = 0
$btnOk.BackColor = $accent
$btnOk.ForeColor = [System.Drawing.Color]::FromArgb(4, 14, 24)
$btnOk.Font = New-Object System.Drawing.Font("Segoe UI", 8.5, [System.Drawing.FontStyle]::Bold)
$btnOk.Location = New-Object System.Drawing.Point(18, 102)
$btnOk.Size = New-Object System.Drawing.Size(96, 24)
$btnOk.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnOk.Add_Click({ $form.Close() })
$form.Controls.Add($btnOk)

$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Text = "Abrir Boveda"
$btnOpen.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
$btnOpen.FlatAppearance.BorderColor = [System.Drawing.Color]::FromArgb(71, 85, 105)
$btnOpen.BackColor = [System.Drawing.Color]::FromArgb(20, 30, 50)
$btnOpen.ForeColor = $fgMain
$btnOpen.Font = New-Object System.Drawing.Font("Segoe UI", 8.5, [System.Drawing.FontStyle]::Bold)
$btnOpen.Location = New-Object System.Drawing.Point(122, 102)
$btnOpen.Size = New-Object System.Drawing.Size(108, 24)
$btnOpen.Cursor = [System.Windows.Forms.Cursors]::Hand
$btnOpen.Add_Click({
  try { Start-Process "http://localhost:5050/calendario" } catch {}
  $form.Close()
})
$form.Controls.Add($btnOpen)

# Auto-cierre a los 18 segundos si el usuario no interactúa
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 18000
$timer.Add_Tick({
  $timer.Stop()
  $form.Close()
})
$timer.Start()

[void]$form.ShowDialog()
$timer.Dispose()
$form.Dispose()
