using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

// Keep native menu navigation, notifications and placement; draw the app's
// graphite surface, two-way sync mark and controls at the display scale.
public sealed class TrayMenu : ContextMenuStrip
{
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr icon);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr window, int key, ref int value, int size);
    readonly float scale;
    readonly Font heading, label, small;
    Color ink, secondary, line, hover, muted, accent;
    readonly Row summary;
    public readonly ToolStripMenuItem OpenPanel, PauseAll, ResumeAll, ExitPanel;

    public TrayMenu() {
        ShowImageMargin = ShowCheckMargin = ShowItemToolTips = false;
        using (Graphics g = CreateGraphics()) scale = g.DpiX / 96f;
        heading = new Font("Microsoft YaHei UI", 10, FontStyle.Bold);
        label = new Font("Microsoft YaHei UI", 9.75f);
        small = new Font("Microsoft YaHei UI", 8.5f);
        AutoSize = false;
        Renderer = new FlatRenderer();
        summary = Add("status", "正在启动", 62);
        Add("rule", "", 9);
        OpenPanel = Add("open", "打开同步面板", 38);
        PauseAll = Add("pause", "暂停全部同步", 38);
        ResumeAll = Add("resume", "恢复全部同步", 38);
        Add("rule", "", 9);
        ExitPanel = Add("exit", "退出面板", 38);
        ExitPanel.AccessibleDescription = "文件同步继续运行";
        int height = Padding.Vertical;
        foreach (ToolStripItem item in Items) height += item.Height + item.Margin.Vertical;
        Size = new Size(Px(252), height);
        ApplyTheme();
        Opening += delegate { ApplyTheme(); };
    }

    int Px(int value) { return (int)Math.Round(value * scale); }
    void ApplyTheme() {
        bool dark = (int)Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) == 0;
        BackColor = dark ? Gray(27) : Gray(255);
        ink = dark ? Gray(242) : Gray(23);
        secondary = dark ? Gray(184) : Gray(94);
        muted = dark ? Gray(121) : Gray(159);
        hover = dark ? Gray(49) : Gray(242);
        line = dark ? Gray(55) : Gray(232);
        int corner = 2; // DWMWCP_ROUND on Windows 11
        DwmSetWindowAttribute(Handle, 33, ref corner, 4);
    }
    static Color Gray(int n) { return Color.FromArgb(n, n, n); }
    static Color StateColor(string state) {
        switch (state) {
            case "green": return Color.FromArgb(24,160,88);
            case "blue": return Color.FromArgb(0,112,243);
            case "yellow": return Color.FromArgb(239,159,20);
            case "red": return Color.FromArgb(229,72,77);
            default: return Gray(145);
        }
    }
    public void SetStatus(string state, string text) {
        accent = StateColor(state);
        summary.Text = text;
        summary.AccessibleName = "Mutagen 同步面板 " + text;
        summary.Invalidate();
    }
    static void RoundRect(Graphics g, Color color, float x, float y, float w, float h, float radius) {
        float d = radius * 2;
        using (var path = new GraphicsPath())
        using (var fill = new SolidBrush(color)) {
            path.AddArc(x, y, d, d, 180, 90);
            path.AddArc(x+w-d, y, d, d, 270, 90);
            path.AddArc(x+w-d, y+h-d, d, d, 0, 90);
            path.AddArc(x, y+h-d, d, d, 90, 90);
            path.CloseFigure();
            g.FillPath(fill, path);
        }
    }
    static void Mark(Graphics g, Color tile, Color arrows) {
        RoundRect(g, tile, 0, 0, 32, 32, 8);
        using (var p = new Pen(arrows, 2.8f)) {
            p.StartCap = p.EndCap = LineCap.Round;
            p.LineJoin = LineJoin.Round;
            g.DrawLines(p, new Point[] { new Point(7,12),new Point(23,12),new Point(19,8) });
            g.DrawLines(p, new Point[] { new Point(25,20),new Point(9,20),new Point(13,24) });
        }
    }
    public static Icon StatusIcon(string state) {
        using (var bmp = new Bitmap(32,32))
        using (var g = Graphics.FromImage(bmp))
        using (var badge = new SolidBrush(StateColor(state))) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            Mark(g, Gray(250), Gray(23));
            g.FillEllipse(Brushes.White, 17,17,15,15);
            g.FillEllipse(badge, 19,19,12,12);
            IntPtr h = bmp.GetHicon();
            try { return (Icon)Icon.FromHandle(h).Clone(); }
            finally { DestroyIcon(h); }
        }
    }
    Row Add(string key, string text, int height) {
        var row = new Row(this, key, text);
        row.AutoSize = false;
        row.Size = new Size(Px(252), Px(height));
        row.Enabled = key != "rule" && key != "status";
        Items.Add(row);
        return row;
    }
    class FlatRenderer : ToolStripRenderer {
        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) {
            e.Graphics.Clear(e.ToolStrip.BackColor);
        }
        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) {
            var m = (TrayMenu)e.ToolStrip;
            using (var p = new Pen(m.line)) e.Graphics.DrawRectangle(p, 0, 0, m.Width-1, m.Height-1);
        }
    }
    class Row : ToolStripMenuItem {
        readonly TrayMenu menu;
        public Row(TrayMenu owner, string key, string text) : base(text) { menu = owner; Name = key; }
        protected override void OnPaint(PaintEventArgs e) { menu.PaintRow(e.Graphics, this); }
    }
    void Caption(Graphics g, string text, Font font, Color color, int x, int y, int w, int h) {
        TextRenderer.DrawText(g, text, font, new Rectangle(Px(x),Px(y),Px(w),Px(h)), color,
            TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.VerticalCenter |
            TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);
    }
    void PaintRow(Graphics g, Row row) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        if (row.Name == "rule") {
            using (var p = new Pen(line)) g.DrawLine(p, Px(10),Px(4),row.Width-Px(10),Px(4));
            return;
        }
        if (row.Name == "status") {
            var save = g.Save();
            g.TranslateTransform(Px(11), Px(13));
            g.ScaleTransform(scale*1.125f, scale*1.125f);
            Mark(g, ink, BackColor);
            g.Restore(save);
            Caption(g, "Mutagen 同步面板", heading, ink, 59, 8, 190, 23);
            using (var b = new SolidBrush(accent)) g.FillEllipse(b, Px(60),Px(38),Px(8),Px(8));
            Caption(g, row.Text, small, secondary, 74, 31, 171, 22);
            return;
        }
        if (row.Enabled && row.Selected) RoundRect(g, hover, Px(5),0,row.Width-Px(10),row.Height,Px(7));
        Color color = row.Enabled ? ink : muted;
        Caption(g, row.Text, label, color, 44, 0, 125, 38);
        if (row.Name == "exit") Caption(g, "同步继续", small, secondary, 190, 0, 58, 38);
        var state = g.Save();
        g.TranslateTransform(Px(14),Px(9));
        g.ScaleTransform(scale*20/24,scale*20/24);
        using (var p = new Pen(color, 1.8f)) {
            p.StartCap = p.EndCap = LineCap.Round;
            p.LineJoin = LineJoin.Round;
            switch (row.Name) {
                case "open":
                    g.DrawRectangle(p, 2.5f,4,19,16);
                    g.DrawLine(p,3,9,21,9);
                    g.DrawLine(p,9,9,9,19);
                    break;
                case "pause":
                    g.DrawRectangle(p,6,5,4,14);
                    g.DrawRectangle(p,14,5,4,14);
                    break;
                case "resume":
                    g.DrawPolygon(p, new Point[]{new Point(7,5),new Point(19,12),new Point(7,19)});
                    break;
                case "exit":
                    g.DrawLine(p,12,2,12,11);
                    g.DrawArc(p,3,4,18,18,-45,270);
                    break;
            }
        }
        g.Restore(state);
    }
    protected override void Dispose(bool disposing) {
        if (disposing) { heading.Dispose(); label.Dispose(); small.Dispose(); }
        base.Dispose(disposing);
    }
}
