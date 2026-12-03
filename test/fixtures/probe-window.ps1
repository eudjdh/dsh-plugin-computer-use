param(
    [string]$OutDir = "$env:TEMP\dsh-cu-probe"
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stateFile = Join-Path $OutDir 'state.json'

$script:clicks = 0
$script:deletes = 0
$form = New-Object System.Windows.Forms.Form
$form.Text = 'DSH CU Probe'
$form.StartPosition = 'Manual'
$form.Bounds = New-Object System.Drawing.Rectangle 300, 220, 540, 380
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(28, 30, 38)

$btn = New-Object System.Windows.Forms.Button
$btn.Name = 'ClickMe'
$btn.Text = 'Click Me'
$btn.Bounds = New-Object System.Drawing.Rectangle 30, 40, 170, 46
$form.Controls.Add($btn)

$btnDialog = New-Object System.Windows.Forms.Button
$btnDialog.Name = 'OpenDialog'
$btnDialog.Text = 'Open Dialog'
$btnDialog.Bounds = New-Object System.Drawing.Rectangle 30, 104, 170, 46
$form.Controls.Add($btnDialog)

$btnDelete = New-Object System.Windows.Forms.Button
$btnDelete.Name = 'DeleteAccount'
$btnDelete.Text = 'Delete Account'
$btnDelete.Bounds = New-Object System.Drawing.Rectangle 220, 104, 170, 46
$form.Controls.Add($btnDelete)

$tb = New-Object System.Windows.Forms.TextBox
$tb.Name = 'InputBox'
$tb.Bounds = New-Object System.Drawing.Rectangle 30, 180, 460, 30
$form.Controls.Add($tb)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Name = 'Status'
$lbl.Text = 'clicks: 0'
$lbl.ForeColor = [System.Drawing.Color]::White
$lbl.Bounds = New-Object System.Drawing.Rectangle 220, 46, 280, 30
$form.Controls.Add($lbl)

$script:dialog = $null

function Save-State {
    $payload = [pscustomobject]@{
        clicks  = [int]$script:clicks
        deletes = [int]$script:deletes
        text    = [string]$tb.Text
        dialog  = ($null -ne $script:dialog -and $script:dialog.Visible)
        at      = (Get-Date).ToString('o')
    }
    [IO.File]::WriteAllText($script:stateFile, ($payload | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding $false))
}

$btn.Add_Click({
        $script:clicks++
        $lbl.Text = "clicks: $script:clicks"
        Save-State
    })

$btnDialog.Add_Click({
        if ($null -eq $script:dialog -or $script:dialog.IsDisposed) {
            $script:dialog = New-Object System.Windows.Forms.Form
            $script:dialog.Text = 'DSH CU Dialog'
            $script:dialog.StartPosition = 'Manual'
            $script:dialog.Bounds = New-Object System.Drawing.Rectangle 880, 260, 380, 200
            $script:dialog.TopMost = $true
            $close = New-Object System.Windows.Forms.Button
            $close.Text = 'Close Dialog'
            $close.Bounds = New-Object System.Drawing.Rectangle 30, 50, 150, 40
            $close.Add_Click({ $script:dialog.Hide() })
            $script:dialog.Controls.Add($close)
        }
        $script:dialog.Show()
        Save-State
    })

$btnDelete.Add_Click({
        $script:deletes++
        $lbl.Text = "deletes: $script:deletes"
        Save-State
    })

$tb.Add_TextChanged({ Save-State })
$form.Add_Shown({ Save-State })

$script:stateFile = $stateFile
$form.Show()
[void][System.Windows.Forms.Application]::Run($form)
