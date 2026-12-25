using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;


internal sealed class DynamicIslandForm : Form
{
    private const int WsExTopMost = 0x00000008;
    private const int WsExToolWindow = 0x00000080;
    private const int WsExNoActivate = 0x08000000;
    private const int DwmBbEnable = 0x1;
    private const int DwmBbBlurRegion = 0x2;
    private const int DwmwaWindowCornerPreference = 33;
    private const int DwmwcpDoNotRound = 1;
    private const int DwmwaBorderColor = 34;
    private const int DwmwaColorNone = unchecked((int)0xFFFFFFFE);
    private const uint ModAlt = 0x0001;
    private const uint ModControl = 0x0002;
    private const uint ModNoRepeat = 0x4000;
    private const uint VkH = 0x48;
    private const int VkLButton = 0x01;
    private const int WmHotkey = 0x0312;
    private const int HotkeyId = 0x4849;
    private const uint SwpNoSize = 0x0001;
    private const uint SwpNoActivate = 0x0010;
    private static readonly IntPtr HwndTopMost = new(-1);

    private const int PillWidthDip = 368;
    private const int PillHeightDip = 38;
    private const int ShadowPadX = 12;
    private const int ShadowPadTop = 8;
    private const int ShadowPadBottom = 14;

    [StructLayout(LayoutKind.Sequential)]
    private struct DWM_BLURBEHIND
    {
        public int dwFlags;
        [MarshalAs(UnmanagedType.Bool)]
        public bool fEnable;
        public IntPtr hRgnBlur;
        [MarshalAs(UnmanagedType.Bool)]
        public bool fTransitionOnMaximized;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmEnableBlurBehindWindow(IntPtr hWnd, ref DWM_BLURBEHIND pBlurBehind);

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateRectRgn(int x1, int y1, int x2, int y2);

    [DllImport("gdi32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteObject(IntPtr hObject);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    private readonly string _targetUrl;
    private readonly string _consoleUrl;
    private readonly uint _wmShow;
    private readonly WebView2 _webView;
    private readonly NotifyIcon _trayIcon;
    private readonly ContextMenuStrip _trayMenu;
    private readonly Icon _appIcon;
    private readonly System.Windows.Forms.Timer _dragTimer;
    private readonly System.Windows.Forms.Timer _retryTimer;

    private int _anchorCenterX;
    private int _anchorTopY;
    private bool _hasSavedAnchor;
    private bool _webViewReady;
    private bool _showingErrorPage;
    private bool _hotkeyRegistered;
    private bool _allowRealExit;

    private bool _dragging;
    private int _dragOffsetX;
    private int _dragOffsetY;

    public DynamicIslandForm(string targetUrl, uint wmShow)
    {
        Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "00000000");

        _targetUrl = targetUrl;
        _consoleUrl = DeriveConsoleRootUrl(targetUrl);
        _wmShow = wmShow;

        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.Black;
        Text = "Local Master Hub";

        _appIcon = HubPanelForm.LoadEmbeddedBrandIcon();
        Icon = _appIcon;

        Rectangle wa = GetPrimaryWorkingArea();
        _anchorCenterX = wa.Left + wa.Width / 2;
        _anchorTopY = wa.Top + ScaleDip(2);
        LoadIslandState();

        (int initW, int initH) = GetFixedPillPixels();
        Rectangle initBounds = ComputeAnchoredBounds(initW, initH);
        Bounds = initBounds;

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.Transparent
        };
        Controls.Add(_webView);

        _dragTimer = new System.Windows.Forms.Timer { Interval = 15 };
        _dragTimer.Tick += OnDragTick;

        _retryTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _retryTimer.Tick += (_, _) => RetryNavigation();

        _trayMenu = new ContextMenuStrip();
        var toggleItem = new ToolStripMenuItem("显示 / 隐藏灵动岛 (Ctrl+Alt+H)");
        toggleItem.Click += (_, _) => ToggleVisibility();

        var summaryItem = new ToolStripMenuItem("切换最近消耗摘要 / 默认指标");
        summaryItem.Click += (_, _) => ToggleSummaryFromHost();

        var resetPosItem = new ToolStripMenuItem("归位到屏幕顶部居中");
        resetPosItem.Click += (_, _) => ResetAnchorToTopCenter();

        var openConsoleItem = new ToolStripMenuItem("在浏览器打开完整控制台");
        openConsoleItem.Click += (_, _) => OpenFullConsoleInBrowser();

        var exitItem = new ToolStripMenuItem("退出灵动岛");
        exitItem.Click += (_, _) => ExitApplication();

        _trayMenu.Items.Add(toggleItem);
        _trayMenu.Items.Add(summaryItem);
        _trayMenu.Items.Add(resetPosItem);
        _trayMenu.Items.Add(openConsoleItem);
        _trayMenu.Items.Add(new ToolStripSeparator());
        _trayMenu.Items.Add(exitItem);

        _trayIcon = new NotifyIcon
        {
            Icon = _appIcon,
            Text = "Local Master Hub 灵动岛 (Ctrl+Alt+H)",
            Visible = true,
            ContextMenuStrip = _trayMenu
        };
        _trayIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                ToggleVisibility();
            }
        };

        SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;
        FormClosing += OnIslandFormClosing;
        Shown += async (_, _) =>
        {
            ApplyFixedPillGeometry();
            await InitializeWebViewAsync();
        };
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= WsExToolWindow | WsExTopMost | WsExNoActivate;
            return cp;
        }
    }

    private int ScaleDip(int dip) => Math.Max(1, (int)Math.Round(dip * (DeviceDpi / 96.0)));

    private static Rectangle GetPrimaryWorkingArea() =>
        Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);

    private Rectangle GetAnchorWorkingArea()
    {
        Point pt = _hasSavedAnchor ? new Point(_anchorCenterX, _anchorTopY) : Point.Empty;
        Screen? scr = _hasSavedAnchor ? Screen.FromPoint(pt) : Screen.PrimaryScreen;
        return (scr ?? Screen.PrimaryScreen)?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
    }

    private (int W, int H) GetFixedPillPixels() =>
        (ScaleDip(PillWidthDip + ShadowPadX * 2), ScaleDip(PillHeightDip + ShadowPadTop + ShadowPadBottom));

    private Rectangle ComputeAnchoredBounds(int widthPx, int heightPx)
    {
        Rectangle wa = GetAnchorWorkingArea();
        int minX = wa.Left;
        int maxX = Math.Max(minX, wa.Right - widthPx);
        int minY = wa.Top;
        int maxY = Math.Max(minY, wa.Bottom - heightPx);
        int x = Math.Clamp(_anchorCenterX - widthPx / 2, minX, maxX);
        int y = Math.Clamp(_anchorTopY, minY, maxY);
        return new Rectangle(x, y, widthPx, heightPx);
    }

    private void EnablePerPixelTransparency()
    {
        if (!IsHandleCreated) return;
        try
        {
            int doNotRound = DwmwcpDoNotRound;
            DwmSetWindowAttribute(Handle, DwmwaWindowCornerPreference, ref doNotRound, sizeof(int));
            int colorNone = DwmwaColorNone;
            DwmSetWindowAttribute(Handle, DwmwaBorderColor, ref colorNone, sizeof(int));

            IntPtr rgn = CreateRectRgn(-1, -1, 0, 0);
            try
            {
                var bb = new DWM_BLURBEHIND
                {
                    dwFlags = DwmBbEnable | DwmBbBlurRegion,
                    fEnable = true,
                    hRgnBlur = rgn
                };
                DwmEnableBlurBehindWindow(Handle, ref bb);
            }
            finally
            {
                if (rgn != IntPtr.Zero) DeleteObject(rgn);
            }
        }
        catch
        {
            // Keep graceful fallback if DWM composition is unavailable
        }
    }

    private void ApplyFixedPillGeometry()
    {
        if (IsDisposed) return;
        (int w, int h) = GetFixedPillPixels();
        Rectangle target = ComputeAnchoredBounds(w, h);
        if (IsHandleCreated)
        {
            SetWindowPos(Handle, HwndTopMost, target.X, target.Y, target.Width, target.Height, SwpNoActivate);
        }
        else
        {
            Bounds = target;
        }
    }

    private void StartHostDrag()
    {
        if (IsDisposed || !Visible || !IsHandleCreated) return;
        Point cur = Cursor.Position;
        _dragOffsetX = cur.X - Left;
        _dragOffsetY = cur.Y - Top;
        _dragging = true;
        _dragTimer.Start();
    }

    private void OnDragTick(object? sender, EventArgs e)
    {
        if (!_dragging || IsDisposed || !IsHandleCreated)
        {
            _dragTimer.Stop();
            _dragging = false;
            return;
        }

        bool leftDown = (GetAsyncKeyState(VkLButton) & 0x8000) != 0;
        Point cur = Cursor.Position;
        Rectangle wa = (Screen.FromPoint(cur) ?? Screen.PrimaryScreen)?.WorkingArea ?? GetPrimaryWorkingArea();
        int pad = ScaleDip(4);
        int nx = Math.Clamp(cur.X - _dragOffsetX, wa.Left + pad, Math.Max(wa.Left + pad, wa.Right - Width - pad));
        int ny = Math.Clamp(cur.Y - _dragOffsetY, wa.Top + pad, Math.Max(wa.Top + pad, wa.Bottom - Height - pad));
        SetWindowPos(Handle, HwndTopMost, nx, ny, 0, 0, SwpNoSize | SwpNoActivate);

        if (!leftDown)
        {
            _dragTimer.Stop();
            _dragging = false;
            _anchorCenterX = nx + Width / 2;
            _anchorTopY = ny;
            _hasSavedAnchor = true;
            SaveIslandState();
        }
    }

    private void ResetAnchorToTopCenter()
    {
        Rectangle wa = GetPrimaryWorkingArea();
        _anchorCenterX = wa.Left + wa.Width / 2;
        _anchorTopY = wa.Top + ScaleDip(2);
        _hasSavedAnchor = true;
        SaveIslandState();
        if (!Visible) Show();
        ApplyFixedPillGeometry();
    }

    private void ToggleVisibility()
    {
        if (IsDisposed) return;
        if (Visible)
        {
            Hide();
        }
        else
        {
            Show();
            ApplyFixedPillGeometry();
        }
    }

    private void ToggleSummaryFromHost()
    {
        if (!Visible)
        {
            Show();
            ApplyFixedPillGeometry();
        }
        if (_webViewReady && _webView.CoreWebView2 is not null && !_showingErrorPage)
        {
            _webView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "toggleSummary" }));
        }
    }

    private void OpenFullConsoleInBrowser()
    {
        try
        {
            Process.Start(new ProcessStartInfo(_consoleUrl) { UseShellExecute = true });
        }
        catch
        {
            // Ignore browser launch error
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        EnablePerPixelTransparency();
        try
        {
            _hotkeyRegistered = RegisterHotKey(Handle, HotkeyId, ModControl | ModAlt | ModNoRepeat, VkH);
        }
        catch
        {
            _hotkeyRegistered = false;
        }
    }

    protected override void OnHandleDestroyed(EventArgs e)
    {
        if (_hotkeyRegistered)
        {
            try { UnregisterHotKey(Handle, HotkeyId); } catch { }
            _hotkeyRegistered = false;
        }
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (_wmShow != 0 && m.Msg == (int)_wmShow)
        {
            if (!Visible) Show();
            ApplyFixedPillGeometry();
            return;
        }

        if (m.Msg == WmHotkey && m.WParam == new IntPtr(HotkeyId))
        {
            ToggleVisibility();
            return;
        }

        base.WndProc(ref m);
    }

    private void OnDisplaySettingsChanged(object? sender, EventArgs e)
    {
        if (IsDisposed || !IsHandleCreated) return;
        BeginInvoke(() =>
        {
            if (IsDisposed) return;
            if (!_hasSavedAnchor)
            {
                Rectangle wa = GetPrimaryWorkingArea();
                _anchorCenterX = wa.Left + wa.Width / 2;
                _anchorTopY = wa.Top + ScaleDip(2);
            }
            ApplyFixedPillGeometry();
        });
    }

    private void OnIslandFormClosing(object? sender, FormClosingEventArgs e)
    {
        SaveIslandState();
        if (!_allowRealExit && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
            return;
        }
        _dragTimer.Stop();
        _retryTimer.Stop();
        _trayIcon.Visible = false;
    }

    private async Task InitializeWebViewAsync()
    {
        if (_webViewReady || IsDisposed) return;
        try
        {
            string userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "GeminiLocalMasterHub",
                "WebView2");
            Directory.CreateDirectory(userDataDir);

            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(
                browserExecutableFolder: null,
                userDataFolder: userDataDir);
            await _webView.EnsureCoreWebView2Async(env);

            if (IsDisposed || _webView.CoreWebView2 is null) return;

            _webView.DefaultBackgroundColor = Color.Transparent;
            CoreWebView2 core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;

            core.WebMessageReceived += OnWebMessageReceived;
            core.NavigationStarting += OnNavigationStarting;
            core.NavigationCompleted += OnNavigationCompleted;
            core.NewWindowRequested += (_, args) => args.Handled = true;

            _webViewReady = true;
            NavigateToTarget();
        }
        catch (Exception ex)
        {
            MessageBox.Show($"WebView2 初始化失败：{ex.Message}", "Local Master Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (e.Uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            e.Uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            _showingErrorPage = false;
            _retryTimer.Stop();
        }
    }

    private void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        if (IsDisposed || _webView.CoreWebView2 is null) return;
        if (e.IsSuccess)
        {
            if (!_showingErrorPage) _retryTimer.Stop();
            return;
        }
        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;

        _showingErrorPage = true;
        _webView.CoreWebView2.NavigateToString(BuildIslandRetryHtml(e.WebErrorStatus.ToString()));
        _retryTimer.Start();
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using JsonDocument doc = JsonDocument.Parse(e.WebMessageAsJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
            if (!doc.RootElement.TryGetProperty("type", out JsonElement typeProp)) return;
            string? msgType = typeProp.GetString();

            switch (msgType)
            {
                case "startDrag":
                    StartHostDrag();
                    break;
                case "contextMenu":
                    SetForegroundWindow(Handle);
                    _trayMenu.Show(Cursor.Position);
                    break;
                case "setStatus":
                    int activeCount = doc.RootElement.TryGetProperty("activeCount", out JsonElement acProp) && acProp.TryGetInt32(out int acVal) ? acVal : 0;
                    int totalCalls = doc.RootElement.TryGetProperty("totalCalls", out JsonElement tcProp) && tcProp.TryGetInt32(out int tcVal) ? tcVal : 0;
                    string toolName = doc.RootElement.TryGetProperty("tool", out JsonElement tnProp) && tnProp.ValueKind == JsonValueKind.String ? (tnProp.GetString() ?? "") : "";
                    UpdateTrayTooltip(activeCount, toolName, totalCalls);
                    break;
                case "retry":
                    RetryNavigation();
                    break;
            }
        }
        catch
        {
            // Ignore malformed messages
        }
    }

    private void UpdateTrayTooltip(int activeCount, string toolName, int totalCalls)
    {
        if (IsDisposed) return;
        string cleanTool = toolName.Length > 24 ? toolName[..24] : toolName;
        string trayText = activeCount > 0
            ? $"Local Master Hub · 执行中({activeCount}) {cleanTool}"
            : $"Local Master Hub 灵动岛 · {totalCalls}次";
        if (trayText.Length > 63) trayText = trayText[..63];
        if (_trayIcon.Text != trayText) _trayIcon.Text = trayText;
    }

    private void RetryNavigation()
    {
        _retryTimer.Stop();
        if (IsDisposed || !_webViewReady || _webView.CoreWebView2 is null) return;
        NavigateToTarget();
    }

    private void NavigateToTarget()
    {
        if (IsDisposed || !_webViewReady || _webView.CoreWebView2 is null) return;
        _retryTimer.Stop();
        _showingErrorPage = false;
        _webView.CoreWebView2.Navigate(_targetUrl);
    }

    private static string DeriveConsoleRootUrl(string url)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out Uri? u))
        {
            return $"{u.Scheme}://{u.Authority}/";
        }
        return "http://127.0.0.1:28791/";
    }

    private static string GetIslandStatePath() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GeminiLocalMasterHub", "island-state.json");

    private void LoadIslandState()
    {
        try
        {
            string p = GetIslandStatePath();
            if (!File.Exists(p)) return;
            using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(p));
            JsonElement r = doc.RootElement;
            if (r.TryGetProperty("anchorCenterX", out JsonElement cxProp) && cxProp.TryGetInt32(out int cx) &&
                r.TryGetProperty("anchorTopY", out JsonElement tyProp) && tyProp.TryGetInt32(out int ty))
            {
                _anchorCenterX = cx;
                _anchorTopY = ty;
                _hasSavedAnchor = true;
            }
        }
        catch
        {
            // Keep default top-center anchor on invalid file
        }
    }

    private void SaveIslandState()
    {
        try
        {
            string p = GetIslandStatePath();
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            File.WriteAllText(p, JsonSerializer.Serialize(new
            {
                anchorCenterX = _anchorCenterX,
                anchorTopY = _anchorTopY
            }));
        }
        catch
        {
            // Ignore write errors
        }
    }

    private static string BuildIslandRetryHtml(string reason)
    {
        string safeReason = System.Net.WebUtility.HtmlEncode(reason);
        return $$"""
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  html{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}
  body{margin:0;width:100%;height:100%;padding:8px 12px 14px;box-sizing:border-box;overflow:hidden;background:transparent;color:#f3f5fa;font:12px/1 "Segoe UI","Microsoft YaHei UI",sans-serif}
  .bar{box-sizing:border-box;width:100%;height:100%;border-radius:19px;background:#0d0f14;border:1px solid rgba(255,255,255,0.13);box-shadow:0 4px 10px rgba(0,0,0,0.38);padding:0 12px;display:flex;align-items:center;justify-content:space-between;gap:8px}
  .dot{width:7px;height:7px;border-radius:50%;background:#fbbf24;display:inline-block;margin-right:6px}
  .txt{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#b4bad0;font-size:11.5px}
  button{border:0;border-radius:99px;padding:4px 10px;background:#6366f1;color:#fff;font:600 11px/1 sans-serif;cursor:pointer;flex:0 0 auto}
</style>
</head>
<body>
  <div class="bar">
    <span class="txt"><i class="dot"></i>等待 Hub 就绪 ({{safeReason}})</span>
    <button type="button" onclick="window.chrome&&window.chrome.webview&&window.chrome.webview.postMessage({type:'retry'})">重试</button>
  </div>
</body>
</html>
""";
    }

    private void ExitApplication()
    {
        _allowRealExit = true;
        _dragTimer.Stop();
        _retryTimer.Stop();
        _trayIcon.Visible = false;
        Application.Exit();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
            _dragTimer.Dispose();
            _retryTimer.Dispose();
            _trayIcon.Visible = false;
            _trayMenu.Dispose();
            _trayIcon.Dispose();
            _webView.Dispose();
            _appIcon.Dispose();
        }
        base.Dispose(disposing);
    }
}
