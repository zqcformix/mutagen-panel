param([switch]$Launch)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
# Atomically elect one tray per project and Windows login. Other launches only signal it.
$key = [Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant() + '|' + $env:PORT)
$hash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($key))
$eventName = "Local\MutagenPanel-$hash"
if ($Launch) {
    # Reuse the existing tray without creating another host. CreateNoWindow
    # also prevents an empty tab being left behind in Windows Terminal.
    $existing = $null
    if ([Threading.EventWaitHandle]::TryOpenExisting($eventName, [ref]$existing)) {
        [void]$existing.Set()
        $existing.Dispose()
        exit 0
    }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = Join-Path $PSHOME 'powershell.exe'
    $info.Arguments = '-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"'
    $info.WorkingDirectory = $root
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    [Diagnostics.Process]::Start($info).Dispose()
    exit 0
}
$owner = $false
$signal = [Threading.EventWaitHandle]::new($false, 'AutoReset', $eventName, [ref]$owner)
if (!$owner) {
    [void]$signal.Set()
    $signal.Dispose()
    exit 0
}

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
function Send-PanelCommand([string]$command) {
    if ($child.HasExited) { return }
    $child.StandardInput.WriteLine($command)
    if ($command -in 'pause','resume') {
        $pauseItem.Enabled = $resumeItem.Enabled = $false
        $script:busy = $true
    }
}

function Set-PanelStatus($status) {
    if ($status.notice) {
        $script:busy = $false
        $kind = if ($status.failed) { 'Error' } else { 'Info' }
        $tray.ShowBalloonTip(4000, 'Mutagen 同步面板', $status.notice, $kind)
        return
    }
    $tray.Icon = $icons[$status.color]
    $tooltip = "Mutagen · $($status.text)"
    $tray.Text = $tooltip.Substring(0, [Math]::Min(63, $tooltip.Length))
    $menu.SetStatus($status.color, $status.text)
    $pauseItem.Enabled = !$script:busy -and $status.pause
    $resumeItem.Enabled = !$script:busy -and $status.resume
}

try {
    Add-Type -Path (Join-Path $PSScriptRoot 'TrayMenu.cs') -ReferencedAssemblies System.Drawing,System.Windows.Forms
    $icons = @{}
    foreach ($name in 'gray','green','blue','yellow','red') { $icons[$name] = [TrayMenu]::StatusIcon($name) }
    $tray = [Windows.Forms.NotifyIcon]::new()
    $menu = [TrayMenu]::new()
    $menu.OpenPanel.add_Click({ Send-PanelCommand 'open' })
    $pauseItem = $menu.PauseAll
    $pauseItem.add_Click({ Send-PanelCommand 'pause' })
    $resumeItem = $menu.ResumeAll
    $resumeItem.add_Click({ Send-PanelCommand 'resume' })
    $menu.ExitPanel.add_Click({
        $menu.Enabled = $false
        $tray.Text = 'Mutagen · 等待当前操作完成后退出'
        Send-PanelCommand 'quit'
    })
    $tray.ContextMenuStrip = $menu
    $tray.add_MouseDoubleClick({ param($sender, $eventArgs)
        if ($eventArgs.Button -eq 'Left') { Send-PanelCommand 'open' }
    })
    Set-PanelStatus @{ color = 'gray'; text = '正在启动' }
    $tray.Visible = $true

    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $start.WorkingDirectory = $root
    $start.Arguments = 'server.js --tray'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $start.RedirectStandardOutput = $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    $child = [Diagnostics.Process]::Start($start)
    $errors = $child.StandardError.ReadToEndAsync()
    $script:line = $child.StandardOutput.ReadLineAsync()
    $timer = [Windows.Forms.Timer]::new()
    $timer.Interval = 150
    $timer.add_Tick({
        if ($child.HasExited) {
            $timer.Stop()
            [Windows.Forms.Application]::ExitThread()
            return
        }
        if ($signal.WaitOne(0)) { Send-PanelCommand 'shortcut' }
        while ($script:line.IsCompleted) {
            $message = $script:line.Result
            if ($null -eq $message) { break }
            $script:line = $child.StandardOutput.ReadLineAsync()
            if ($message.StartsWith('{')) { Set-PanelStatus (ConvertFrom-Json -InputObject $message) }
        }
    })
    $timer.Start()
    [Windows.Forms.Application]::Run()
    if ($child.ExitCode -notin 0,20) { throw "面板异常退出（$($child.ExitCode)）。$($errors.Result)" }
} catch {
    [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Mutagen 同步面板', 'OK', 'Error')
} finally {
    if ($timer) { $timer.Dispose() }
    if ($tray) { $tray.Visible = $false; $tray.Dispose() }
    if ($menu) { $menu.Dispose() }
    if ($icons) { foreach ($icon in $icons.Values) { $icon.Dispose() } }
    if ($child) { $child.StandardInput.Close(); $child.Dispose() }
    $signal.Dispose()
}
