param(
  [string]$Title = 'CRW CUA Fixture'
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = $Title
$form.Width = 460
$form.Height = 300
$form.StartPosition = 'CenterScreen'

$nameBox = New-Object System.Windows.Forms.TextBox
$nameBox.Name = 'NameBox'
$nameBox.Location = New-Object System.Drawing.Point(24, 24)
$nameBox.Width = 260
$nameBox.Text = 'hello'
$form.Controls.Add($nameBox)

$clickButton = New-Object System.Windows.Forms.Button
$clickButton.Name = 'ClickButton'
$clickButton.Text = 'Click Me'
$clickButton.Location = New-Object System.Drawing.Point(300, 22)
$clickButton.Width = 110
$form.Controls.Add($clickButton)

$flagBox = New-Object System.Windows.Forms.CheckBox
$flagBox.Name = 'FlagBox'
$flagBox.Text = 'Enable feature'
$flagBox.Location = New-Object System.Drawing.Point(24, 70)
$flagBox.Width = 200
$form.Controls.Add($flagBox)

$status = New-Object System.Windows.Forms.Label
$status.Name = 'StatusLabel'
$status.Text = 'clicks: 0'
$status.Location = New-Object System.Drawing.Point(24, 110)
$status.Width = 360
$status.Height = 24
$form.Controls.Add($status)

$passwordBox = New-Object System.Windows.Forms.TextBox
$passwordBox.Name = 'PasswordBox'
$passwordBox.Location = New-Object System.Drawing.Point(24, 150)
$passwordBox.Width = 260
$passwordBox.UseSystemPasswordChar = $true
$passwordBox.Text = 'secret123'
$form.Controls.Add($passwordBox)

$clickButton.Add_Click({
  $script:clicks = $script:clicks + 1
  $status.Text = "clicks: $($script:clicks)"
})
$script:clicks = 0

[System.Windows.Forms.Application]::Run($form)