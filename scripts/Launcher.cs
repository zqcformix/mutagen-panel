using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

internal static class Launcher
{
    [STAThread]
    private static void Main()
    {
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string tray = Path.Combine(root, @"scripts\tray.ps1");
            if (!File.Exists(tray))
                throw new FileNotFoundException("找不到托盘脚本：" + tray);

            // tray.ps1 owns the single-instance event, including on a cold start.
            Process.Start(new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
                Arguments = "-NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File \"" + tray + "\"",
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true
            }).Dispose();
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Mutagen 同步面板", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }
}
