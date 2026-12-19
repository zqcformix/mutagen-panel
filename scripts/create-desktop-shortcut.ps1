$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $projectRoot 'MutagenPanel.exe'
$icon = Get-Item -LiteralPath (Join-Path $projectRoot 'public\mutagen-panel.ico')
$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop) {
    throw 'Windows desktop folder could not be found.'
}

$compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
& $compiler /nologo /target:winexe /codepage:65001 "/win32icon:$($icon.FullName)" "/out:$launcher" (Join-Path $PSScriptRoot 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Failed to build the desktop launcher.' }

$shell = New-Object -ComObject WScript.Shell
$shortcutName = 'Mutagen 同步面板.lnk'
$shortcutPath = Join-Path $desktop $shortcutName
if (!(Test-Path -LiteralPath $shortcutPath)) {
    $targets = @($launcher, (Join-Path $projectRoot 'mutagen-panel启动.bat'), (Join-Path $projectRoot 'mutagen-panel.bat'))
    foreach ($name in 'mutagen-panel.bat.lnk', 'mutagen-panel启动.bat.lnk') {
        $oldPath = Join-Path $desktop $name
        if ((Test-Path -LiteralPath $oldPath -PathType Leaf) -and $shell.CreateShortcut($oldPath).TargetPath -in $targets) {
            Rename-Item -LiteralPath $oldPath -NewName $shortcutName
            break
        }
    }
}
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $launcher
$shortcut.Arguments = ''
$shortcut.WorkingDirectory = $projectRoot
$shortcut.IconLocation = $icon.FullName + ',0'
$shortcut.Description = 'Mutagen 同步面板'
$shortcut.Save()

Write-Host "Desktop shortcut created: $shortcutPath"
