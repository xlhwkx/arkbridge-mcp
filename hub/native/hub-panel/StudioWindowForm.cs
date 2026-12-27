using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;

internal sealed class StudioWindowForm : Form
{
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaWindowCornerPreference = 33;
    private const int DwmwaBorderColor = 34;
    private const int DwmwcpDoNotRound = 1;
    private const int DwmwcpRound = 2;
    private const int DwmwaColorNone = unchecked((int)0xFFFFFFFE);

    private const int WmSetIcon = 0x0080;
    private const int IconSmall = 0;
    private const int IconBig = 1;
    private const int WmNcHitTest = 0x0084;
    private const int WmNclButtonDown = 0x00A1;
    private const int WsMinimizeBox = 0x00020000;
    private const int WsMaximizeBox = 0x00010000;
    private const int WsSysMenu = 0x00080000;

    private const int HtCaption = 2;
    private const int HtLeft = 10;
    private const int HtRight = 11;
    private const int HtTop = 12;
    private const int HtTopLeft = 13;
    private const int HtTopRight = 14;
    private const int HtBottom = 15;
    private const int HtBottomLeft = 16;
    private const int HtBottomRight = 17;

    private const int DefaultWidthDip = 1360;
    private const int DefaultHeightDip = 860;
    private const int MinWidthDip = 1040;
    private const int MinHeightDip = 680;
    private const int ResizeFrameDip = 4;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    private readonly string _studioUrl;
    private readonly DaemonWatchdog? _watchdog;
    private readonly WebView2 _webView;
    private readonly System.Windows.Forms.Timer _retryTimer;

    private bool _webViewReady;
    private bool _showingRetryPage;
    private bool _allowRealClose;
    private bool _isDarkTheme = true;
    private Icon? _taskbarIconBig;
    private Icon? _taskbarIconSmall;

    public StudioWindowForm(string studioUrl, DaemonWatchdog? watchdog = null)
    {
        _studioUrl = studioUrl;
        _watchdog = watchdog;

        AutoScaleMode = AutoScaleMode.Dpi;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = true;
        DoubleBuffered = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.FromArgb(255, 13, 15, 20);
        ForeColor = Color.FromArgb(255, 243, 245, 251);
        Text = System.Globalization.CultureInfo.CurrentUICulture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase)
            ? "ArkBridge 工作台"
            : "ArkBridge Studio";
        Icon = HubPanelForm.LoadEmbeddedBrandIcon(48);
        _taskbarIconBig = HubPanelForm.LoadEmbeddedBrandIcon(48);
        _taskbarIconSmall = HubPanelForm.LoadEmbeddedBrandIcon(16);

        MinimumSize = new Size(ScaleDip(MinWidthDip), ScaleDip(MinHeightDip));
        ApplyInitialBounds();
        UpdateFrameChrome();

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(255, 13, 15, 20)
        };
        Controls.Add(_webView);

        _retryTimer = new System.Windows.Forms.Timer { Interval = 1800 };
        _retryTimer.Tick += (_, _) => RetryStudioNavigation();

        FormClosing += OnStudioFormClosing;
        FormClosed += (_, _) => SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
        SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;
        DpiChanged += (_, _) => HealWindowGeometry();
        Resize += (_, _) =>
        {
            UpdateFrameChrome();
            SyncWindowStateToWebView();
        };
        ResizeEnd += (_, _) => SaveStudioBounds();
        Shown += async (_, _) => await InitializeStudioWebViewAsync();
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.Style |= WsMinimizeBox | WsMaximizeBox | WsSysMenu;
            return cp;
        }
    }

    public void AllowRealClose()
    {
        _allowRealClose = true;
    }

    public void PresentAndFocus()
    {
        if (IsDisposed) return;
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        Activate();
        BringToFront();
        if (IsHandleCreated)
        {
            SetForegroundWindow(Handle);
        }
    }

    private void UpdateFrameChrome()
    {
        bool isMax = WindowState == FormWindowState.Maximized;
        int pad = isMax ? 0 : ScaleDip(ResizeFrameDip);
        if (Padding.Left != pad)
        {
            Padding = new Padding(pad);
        }
        if (!IsHandleCreated) return;
        try
        {
            int cornerPref = isMax ? DwmwcpDoNotRound : DwmwcpRound;
            DwmSetWindowAttribute(Handle, DwmwaWindowCornerPreference, ref cornerPref, sizeof(int));

            // COLORREF is 0x00BBGGRR
            int borderColor = isMax
                ? DwmwaColorNone
                : (_isDarkTheme ? 0x003D2F2A : 0x00E2D6CE);
            DwmSetWindowAttribute(Handle, DwmwaBorderColor, ref borderColor, sizeof(int));
        }
        catch
        {
            // Older Windows 10 builds ignore DWM corner/border attributes gracefully
        }
    }

    private void ApplyWindowTheme(bool isDark)
    {
        _isDarkTheme = isDark;
        Color bg = isDark ? Color.FromArgb(255, 13, 15, 20) : Color.FromArgb(255, 244, 246, 251);
        BackColor = bg;
        if (_webViewReady)
        {
            _webView.DefaultBackgroundColor = bg;
        }
        if (!IsHandleCreated) return;
        try
        {
            int useDark = isDark ? 1 : 0;
            DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkMode, ref useDark, sizeof(int));
        }
        catch
        {
            // Ignore on older builds
        }
        UpdateFrameChrome();
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        MaximizedBounds = Screen.FromHandle(Handle).WorkingArea;
        ApplyWindowTheme(isDark: _isDarkTheme);
        if (_taskbarIconBig is not null)
        {
            SendMessage(Handle, WmSetIcon, (IntPtr)IconBig, _taskbarIconBig.Handle);
        }
        if (_taskbarIconSmall is not null)
        {
            SendMessage(Handle, WmSetIcon, (IntPtr)IconSmall, _taskbarIconSmall.Handle);
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmNcHitTest && WindowState == FormWindowState.Normal)
        {
            base.WndProc(ref m);
            Point screenPt = new(unchecked((short)(long)m.LParam), unchecked((short)((long)m.LParam >> 16)));
            Point clientPt = PointToClient(screenPt);
            int grip = Math.Max(6, ScaleDip(7));
            bool left = clientPt.X < grip;
            bool right = clientPt.X >= ClientSize.Width - grip;
            bool top = clientPt.Y < grip;
            bool bottom = clientPt.Y >= ClientSize.Height - grip;

            if (top && left) { m.Result = (IntPtr)HtTopLeft; return; }
            if (top && right) { m.Result = (IntPtr)HtTopRight; return; }
            if (bottom && left) { m.Result = (IntPtr)HtBottomLeft; return; }
            if (bottom && right) { m.Result = (IntPtr)HtBottomRight; return; }
            if (left) { m.Result = (IntPtr)HtLeft; return; }
            if (right) { m.Result = (IntPtr)HtRight; return; }
            if (top) { m.Result = (IntPtr)HtTop; return; }
            if (bottom) { m.Result = (IntPtr)HtBottom; return; }
            return;
        }

        base.WndProc(ref m);
    }

    private int ScaleDip(int dip) => Math.Max(1, (int)Math.Round(dip * (DeviceDpi / 96.0)));

    private void ApplyInitialBounds()
    {
        Rectangle wa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
        int defW = Math.Min(ScaleDip(DefaultWidthDip), Math.Max(ScaleDip(MinWidthDip), wa.Width - ScaleDip(48)));
        int defH = Math.Min(ScaleDip(DefaultHeightDip), Math.Max(ScaleDip(MinHeightDip), wa.Height - ScaleDip(48)));
        int defX = wa.Left + (wa.Width - defW) / 2;
        int defY = wa.Top + (wa.Height - defH) / 2;

        try
        {
            string p = GetStudioStatePath();
            if (File.Exists(p))
            {
                using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(p));
                JsonElement r = doc.RootElement;
                if (r.TryGetProperty("x", out JsonElement xp) && xp.TryGetInt32(out int sx) &&
                    r.TryGetProperty("y", out JsonElement yp) && yp.TryGetInt32(out int sy) &&
                    r.TryGetProperty("width", out JsonElement wp) && wp.TryGetInt32(out int sw) &&
                    r.TryGetProperty("height", out JsonElement hp) && hp.TryGetInt32(out int sh))
                {
                    var candidate = new Rectangle(sx, sy, Math.Max(MinimumSize.Width, sw), Math.Max(MinimumSize.Height, sh));
                    if (TryClampToActiveMonitor(candidate, out Rectangle clamped, out Screen targetScreen))
                    {
                        Bounds = clamped;
                        MaximizedBounds = targetScreen.WorkingArea;
                        if (r.TryGetProperty("maximized", out JsonElement mp) && mp.ValueKind == JsonValueKind.True)
                        {
                            WindowState = FormWindowState.Maximized;
                        }
                        return;
                    }
                }
            }
        }
        catch
        {
            // Fall back to centered bounds
        }

        Bounds = new Rectangle(defX, defY, defW, defH);
        MaximizedBounds = wa;
    }

    private bool TryClampToActiveMonitor(Rectangle candidate, out Rectangle clamped, out Screen targetScreen)
    {
        int minOverlapW = ScaleDip(140);
        int minOverlapH = ScaleDip(80);
        Screen? matched = null;
        foreach (Screen s in Screen.AllScreens)
        {
            Rectangle inter = Rectangle.Intersect(s.WorkingArea, candidate);
            if (inter.Width >= minOverlapW && inter.Height >= minOverlapH)
            {
                matched = s;
                break;
            }
        }
        if (matched is null)
        {
            targetScreen = Screen.PrimaryScreen ?? Screen.FromRectangle(candidate);
            clamped = Rectangle.Empty;
            return false;
        }
        targetScreen = matched;
        Rectangle mwa = matched.WorkingArea;
        int w = Math.Clamp(candidate.Width, Math.Min(MinimumSize.Width, mwa.Width), mwa.Width);
        int h = Math.Clamp(candidate.Height, Math.Min(MinimumSize.Height, mwa.Height), mwa.Height);
        int minVisibleX = ScaleDip(180);
        int x = Math.Clamp(candidate.X, mwa.Left - Math.Max(0, w - minVisibleX), Math.Max(mwa.Left, mwa.Right - minVisibleX));
        int y = Math.Clamp(candidate.Y, mwa.Top, Math.Max(mwa.Top, mwa.Bottom - ScaleDip(72)));
        clamped = new Rectangle(x, y, w, h);
        return true;
    }

    private void OnDisplaySettingsChanged(object? sender, EventArgs e)
    {
        if (IsDisposed || !IsHandleCreated) return;
        BeginInvoke(HealWindowGeometry);
    }

    private void HealWindowGeometry()
    {
        if (IsDisposed) return;
        MinimumSize = new Size(ScaleDip(MinWidthDip), ScaleDip(MinHeightDip));
        UpdateFrameChrome();
        if (WindowState == FormWindowState.Maximized)
        {
            MaximizedBounds = Screen.FromHandle(Handle).WorkingArea;
            return;
        }
        if (WindowState == FormWindowState.Normal)
        {
            if (TryClampToActiveMonitor(Bounds, out Rectangle clamped, out Screen scr))
            {
                MaximizedBounds = scr.WorkingArea;
                if (Bounds != clamped) Bounds = clamped;
            }
            else
            {
                Rectangle pwa = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
                int w = Math.Min(ScaleDip(DefaultWidthDip), Math.Max(MinimumSize.Width, pwa.Width - ScaleDip(48)));
                int h = Math.Min(ScaleDip(DefaultHeightDip), Math.Max(MinimumSize.Height, pwa.Height - ScaleDip(48)));
                MaximizedBounds = pwa;
                Bounds = new Rectangle(pwa.Left + (pwa.Width - w) / 2, pwa.Top + (pwa.Height - h) / 2, w, h);
            }
            SaveStudioBounds();
        }
    }

    private void SaveStudioBounds()
    {
        if (IsDisposed) return;
        try
        {
            Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            if (b.Width < MinimumSize.Width || b.Height < MinimumSize.Height) return;
            string p = GetStudioStatePath();
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            File.WriteAllText(p, JsonSerializer.Serialize(new
            {
                x = b.X,
                y = b.Y,
                width = b.Width,
                height = b.Height,
                maximized = WindowState == FormWindowState.Maximized
            }));
        }
        catch
        {
            // Ignore state write failures
        }
    }

    private static string GetStudioStatePath() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GeminiLocalMasterHub", "studio-state.json");

    private void OnStudioFormClosing(object? sender, FormClosingEventArgs e)
    {
        SaveStudioBounds();
        _retryTimer.Stop();
    }

    private async Task InitializeStudioWebViewAsync()
    {
        if (_webViewReady || IsDisposed) return;
        try
        {
            string userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "GeminiLocalMasterHub",
                "WebView2Studio");
            Directory.CreateDirectory(userDataDir);

            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(
                browserExecutableFolder: null,
                userDataFolder: userDataDir);
            await _webView.EnsureCoreWebView2Async(env);

            if (IsDisposed || _webView.CoreWebView2 is null) return;

            _webView.DefaultBackgroundColor = Color.FromArgb(255, 13, 15, 20);
            CoreWebView2 core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;

            core.WebMessageReceived += OnStudioWebMessage;
            core.NavigationCompleted += OnStudioNavigationCompleted;
            core.NewWindowRequested += (_, args) => args.Handled = true;

            _webViewReady = true;
            NavigateStudio();
        }
        catch (Exception ex)
        {
            MessageBox.Show($"Studio WebView2 初始化失败：{ex.Message}", "ArkBridge Studio", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void SyncWindowStateToWebView()
    {
        if (IsDisposed || !_webViewReady || _webView.CoreWebView2 is null) return;
        try
        {
            bool isMax = WindowState == FormWindowState.Maximized;
            _webView.CoreWebView2.PostWebMessageAsJson(
                isMax
                    ? "{\"type\":\"windowState\",\"maximized\":true}"
                    : "{\"type\":\"windowState\",\"maximized\":false}");
        }
        catch
        {
            // Ignore transient navigation races
        }
    }

    private void ToggleMaximizeRestore()
    {
        if (WindowState == FormWindowState.Maximized)
        {
            WindowState = FormWindowState.Normal;
        }
        else
        {
            MaximizedBounds = Screen.FromHandle(Handle).WorkingArea;
            WindowState = FormWindowState.Maximized;
        }
        UpdateFrameChrome();
        SyncWindowStateToWebView();
        SaveStudioBounds();
    }

    private void NavigateStudio()
    {
        if (IsDisposed || !_webViewReady || _webView.CoreWebView2 is null) return;
        _retryTimer.Stop();
        _showingRetryPage = false;
        _webView.CoreWebView2.Navigate(_studioUrl);
    }

    private void RetryStudioNavigation()
    {
        _retryTimer.Stop();
        _watchdog?.TriggerImmediateHeal();
        NavigateStudio();
    }

    private void OnStudioNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (IsDisposed || _webView.CoreWebView2 is null) return;
        if (e.IsSuccess)
        {
            if (!_showingRetryPage) _retryTimer.Stop();
            SyncWindowStateToWebView();
            return;
        }
        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;

        _watchdog?.TriggerImmediateHeal();
        _showingRetryPage = true;
        _webView.CoreWebView2.NavigateToString(BuildStudioBootHtml(e.WebErrorStatus.ToString()));
        _retryTimer.Start();
    }

    private void OnStudioWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using JsonDocument doc = JsonDocument.Parse(e.WebMessageAsJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            if (!doc.RootElement.TryGetProperty("type", out JsonElement tp)) return;
            string? msgType = tp.GetString();

            if (msgType == "dragWindow")
            {
                if (IsHandleCreated)
                {
                    ReleaseCapture();
                    SendMessage(Handle, WmNclButtonDown, (IntPtr)HtCaption, IntPtr.Zero);
                }
            }
            else if (msgType == "windowControl")
            {
                string action = doc.RootElement.TryGetProperty("action", out JsonElement ap)
                    ? (ap.GetString() ?? "")
                    : "";
                if (action == "minimize")
                {
                    WindowState = FormWindowState.Minimized;
                }
                else if (action == "toggleMaximize")
                {
                    ToggleMaximizeRestore();
                }
                else if (action == "close")
                {
                    Close();
                }
                else if (action == "queryState")
                {
                    SyncWindowStateToWebView();
                }
            }
            else if (msgType == "openExternal")
            {
                string? extUrl = doc.RootElement.TryGetProperty("url", out JsonElement up) ? up.GetString() : null;
                if (!string.IsNullOrWhiteSpace(extUrl) &&
                    Uri.TryCreate(extUrl, UriKind.Absolute, out Uri? u) &&
                    (u.Scheme == Uri.UriSchemeHttps || u.Scheme == Uri.UriSchemeHttp))
                {
                    Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
                }
            }
            else if (msgType == "retry")
            {
                RetryStudioNavigation();
            }
            else if (msgType == "setTheme")
            {
                bool isDark = !doc.RootElement.TryGetProperty("resolved", out JsonElement rp) ||
                              !string.Equals(rp.GetString(), "light", StringComparison.OrdinalIgnoreCase);
                ApplyWindowTheme(isDark);
            }
            else if (msgType == "setLang")
            {
                bool isEn = doc.RootElement.TryGetProperty("lang", out JsonElement lp) &&
                            lp.ValueKind == JsonValueKind.String &&
                            (lp.GetString() ?? "").StartsWith("en", StringComparison.OrdinalIgnoreCase);
                Text = isEn ? "ArkBridge Studio" : "ArkBridge 工作台";
            }
        }
        catch
        {
            // Ignore malformed messages
        }
    }

    private static string BuildStudioBootHtml(string reason)
    {
        string safe = System.Net.WebUtility.HtmlEncode(reason);
        return $$"""
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#0b0d12;color:#f3f5fb;font:13px/1.5 "Segoe UI","Microsoft YaHei UI",sans-serif;display:flex;align-items:center;justify-content:center}
  .box{width:420px;padding:26px 28px;border-radius:12px;background:#141823;border:1px solid rgba(255,255,255,0.1);box-shadow:0 18px 42px rgba(0,0,0,0.5);text-align:center}
  .spin{width:26px;height:26px;border-radius:50%;border:2.5px solid rgba(99,102,241,0.25);border-top-color:#818cf8;margin:0 auto 14px;animation:r .8s linear infinite}
  @keyframes r{to{transform:rotate(360deg)} }
  h1{margin:0 0 6px;font-size:15px}
  p{margin:0 0 16px;color:#858ea8;font-size:12px}
  button{border:0;border-radius:7px;padding:7px 16px;background:#6366f1;color:#fff;font:600 12px/1 sans-serif;cursor:pointer}
</style>
</head>
<body>
  <div class="box">
    <div class="spin"></div>
    <h1>正在重新连接 ArkBridge 本地服务...</h1>
    <p>状态: {{safe}} · 无需手动操作终端，服务就绪后将自动载入工作台</p>
    <button type="button" onclick="window.chrome&&window.chrome.webview&&window.chrome.webview.postMessage({type:'retry'})">立即重连</button>
  </div>
</body>
</html>
""";
    }
}
