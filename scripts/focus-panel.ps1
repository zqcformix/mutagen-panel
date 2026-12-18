param([Parameter(Mandatory)][string]$Title)

# Windows PowerShell 5.1. Select the tab without reloading it or sending keystrokes.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Name PanelWindow -Namespace Native -MemberDefinition @'
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
'@

$browserIds = @(Get-Process -Name chrome,msedge,firefox,brave,vivaldi,opera -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object Id)
if (!$browserIds.Count) { exit 1 }

$root = [System.Windows.Automation.AutomationElement]::RootElement
$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
$tabFilter = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::TabItem)
# Chromium appends a localized group description after " - " for grouped tabs.
$pattern = '^(?:\(\d+\) )?' + [regex]::Escape($Title) + '(?: - .+)?$'
foreach ($window in $windows) {
    try {
        if ($window.Current.ProcessId -notin $browserIds) { continue }
        $tabs = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabFilter)
        $target = $null
        $matchesFound = 0
        foreach ($tab in $tabs) {
            if ($tab.Current.Name -notmatch $pattern) { continue }
            $matchesFound++
            $selection = $tab.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
            if (!$target -or $selection.Current.IsSelected) { $target = $selection }
        }
        Write-Verbose "Matching tabs: $matchesFound"
        if (!$target) { continue }
        $hwnd = [IntPtr]$window.Current.NativeWindowHandle
        if ([Native.PanelWindow]::IsIconic($hwnd)) {
            [void][Native.PanelWindow]::ShowWindowAsync($hwnd, 9) # SW_RESTORE
        }
        if (!$target.Current.IsSelected) {
            Write-Verbose 'Selecting background tab'
            $target.Select()
        }
        if (![Native.PanelWindow]::SetForegroundWindow($hwnd) -and
            [Native.PanelWindow]::GetForegroundWindow() -ne $hwnd) {
            # A selected tab should never be duplicated if Windows restricts focus.
            try { $window.SetFocus() } catch { Write-Verbose $_ }
        }
        exit 0
    } catch {
        # The window or tab may have closed during enumeration.
        Write-Verbose $_
    }
}
exit 1
