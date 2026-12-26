param(
  [string]$Title = 'CRW CUA Dialog Fixture',
  [string]$DialogTitle = '',
  [ValidateSet('modal', 'owned', 'none')]
  [string]$Mode = 'modal',
  [switch]$StartMinimized
)

# Owner form + owned dialog fixture for the opt-in dialog tests.
#   -Mode modal   shows a modal dialog owned by the owner form (owner disabled)
#   -Mode owned   shows a non-modal owned dialog (owner stays enabled)
#   -Mode none    shows the owner form only
# -StartMinimized minimizes the owner form before the dialog is shown.

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

if (-not $DialogTitle) { $DialogTitle = "$Title Dialog" }

$script:ownerClicks = 0
$script:dialogClicks = 0

$form = New-Object System.Windows.Forms.Form
$form.Text = $Title
$form.Width = 440
$form.Height = 260
$form.StartPosition = 'CenterScreen'

$ownerBox = New-Object System.Windows.Forms.TextBox
$ownerBox.Name = 'OwnerBox'
$ownerBox.Location = New-Object System.Drawing.Point(24, 24)
$ownerBox.Width = 220
$ownerBox.Text = 'owner'
$form.Controls.Add($ownerBox)

$ownerButton = New-Object System.Windows.Forms.Button
$ownerButton.Name = 'OwnerAction'
$ownerButton.Text = 'Owner Action'
$ownerButton.Location = New-Object System.Drawing.Point(260, 22)
$ownerButton.Width = 130
$form.Controls.Add($ownerButton)

$ownerStatus = New-Object System.Windows.Forms.Label
$ownerStatus.Name = 'OwnerStatus'
$ownerStatus.Text = 'owner clicks: 0'
$ownerStatus.Location = New-Object System.Drawing.Point(24, 70)
$ownerStatus.Width = 360
$ownerStatus.Height = 24
$form.Controls.Add($ownerStatus)

$ownerButton.Add_Click({
  $script:ownerClicks = $script:ownerClicks + 1
  $ownerStatus.Text = "owner clicks: $($script:ownerClicks)"
})

if ($Mode -ne 'none') {
  $dialog = New-Object System.Windows.Forms.Form
  $dialog.Text = $DialogTitle
  $dialog.Width = 380
  $dialog.Height = 220
  $dialog.StartPosition = 'CenterScreen'
  $dialog.ShowInTaskbar = $false

  $dialogStatus = New-Object System.Windows.Forms.Label
  $dialogStatus.Name = 'DialogStatus'
  $dialogStatus.Text = 'dialog clicks: 0'
  $dialogStatus.Location = New-Object System.Drawing.Point(24, 20)
  $dialogStatus.Width = 320
  $dialogStatus.Height = 24
  $dialog.Controls.Add($dialogStatus)

  $dialogOk = New-Object System.Windows.Forms.Button
  $dialogOk.Name = 'DialogOK'
  $dialogOk.Text = 'Dialog OK'
  $dialogOk.Location = New-Object System.Drawing.Point(24, 56)
  $dialogOk.Width = 130
  $dialog.Controls.Add($dialogOk)

  $closeDialog = New-Object System.Windows.Forms.Button
  $closeDialog.Name = 'CloseDialog'
  $closeDialog.Text = 'Close Dialog'
  $closeDialog.Location = New-Object System.Drawing.Point(170, 56)
  $closeDialog.Width = 130
  $dialog.Controls.Add($closeDialog)

  $ownerStateLabel = New-Object System.Windows.Forms.Label
  $ownerStateLabel.Name = 'OwnerStateLabel'
  $ownerStateLabel.Text = 'owner state: Normal'
  $ownerStateLabel.Location = New-Object System.Drawing.Point(24, 100)
  $ownerStateLabel.Width = 320
  $ownerStateLabel.Height = 24
  $dialog.Controls.Add($ownerStateLabel)

  $dialogOk.Add_Click({
    $script:dialogClicks = $script:dialogClicks + 1
    $dialogStatus.Text = "dialog clicks: $($script:dialogClicks)"
  })
  $closeDialog.Add_Click({
    $dialog.Close()
  })

  $ownerStateTimer = New-Object System.Windows.Forms.Timer
  $ownerStateTimer.Interval = 250
  $ownerStateTimer.Add_Tick({
    $ownerStateLabel.Text = "owner state: $($form.WindowState)"
  })
  $dialog.Add_Shown({ $ownerStateTimer.Start() })
  $dialog.Add_FormClosed({ $ownerStateTimer.Stop() })
}

$script:shown = $false
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 350
$timer.Add_Tick({
  if ($script:shown) { return }
  $script:shown = $true
  $timer.Stop()
  if ($StartMinimized) { $form.WindowState = 'Minimized' }
  if ($Mode -eq 'modal') {
    $dialog.ShowDialog($form)
  } elseif ($Mode -eq 'owned') {
    $dialog.Show($form)
  }
})
$form.Add_Shown({ $timer.Start() })

[System.Windows.Forms.Application]::Run($form)
