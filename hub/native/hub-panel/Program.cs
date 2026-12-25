using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;

internal static class Program
{
    private const string MutexName = @"Local\GeminiLocalMasterHubPanel_SingleInstance";
    private const string ShowMessageName = "WM_GEMINI_HUB_PANEL_SHOW";
    private const string DefaultUrl = "http://127.0.0.1:28791/";
    private static readonly IntPtr HwndBroadcast = new(0xFFFF);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint RegisterWindowMessage(string lpString);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [STAThread]
    private static void Main(string[] args)
    {
        uint wmShow = RegisterWindowMessage(ShowMessageName);
        using var singleInstance = new Mutex(true, MutexName, out bool createdNew);
        if (!createdNew)
        {
            if (wmShow != 0)
            {
                PostMessage(HwndBroadcast, wmShow, IntPtr.Zero, IntPtr.Zero);
            }
            return;
        }

        string targetUrl = ParseTargetUrl(args);

        ApplicationConfiguration.Initialize();
        Application.Run(new HubPanelForm(targetUrl, wmShow));
        GC.KeepAlive(singleInstance);
    }

    private static string ParseTargetUrl(string[] args)
    {
        string? raw = null;
        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            if (arg.StartsWith("--url=", StringComparison.OrdinalIgnoreCase))
            {
                raw = arg["--url=".Length..].Trim();
                break;
            }
            if (arg.Equals("--url", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                raw = args[i + 1].Trim();
                break;
            }
        }

        if (!string.IsNullOrWhiteSpace(raw) &&
            Uri.TryCreate(raw, UriKind.Absolute, out Uri? parsed) &&
            (parsed.Scheme == Uri.UriSchemeHttp || parsed.Scheme == Uri.UriSchemeHttps) &&
            parsed.IsLoopback)
        {
            return parsed.AbsoluteUri;
        }

        return DefaultUrl;
    }
}

internal sealed class HubPanelForm : Form
{
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaUseImmersiveDarkModeBefore20H1 = 19;
    private const uint ModAlt = 0x0001;
    private const uint ModControl = 0x0002;
    private const uint ModNoRepeat = 0x4000;
    private const uint VkH = 0x48;
    private const int WmHotkey = 0x0312;
    private const int HotkeyId = 0x4848;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private readonly string _targetUrl;
    private readonly uint _wmShow;
    private readonly WebView2 _webView;
    private readonly NotifyIcon _trayIcon;
    private readonly ToolStripMenuItem _pinMenuItem;
    private readonly Icon _appIcon;
    private readonly System.Windows.Forms.Timer _retryTimer;

    private bool _allowRealExit;
    private bool _isDark;
    private bool _themeOverridden;
    private bool _showingErrorPage;
    private bool _webViewReady;
    private bool _hotkeyRegistered;

    public HubPanelForm(string targetUrl, uint wmShow)
    {
        _targetUrl = targetUrl;
        _wmShow = wmShow;
        _isDark = DetectSystemDarkMode();

        AutoScaleMode = AutoScaleMode.None;
        Text = "Local Master Hub";

        Rectangle workingArea = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
        int width = 520;
        int height = Math.Min(900, Math.Max(600, workingArea.Height - 28));
        MinimumSize = new Size(420, 580);
        StartPosition = FormStartPosition.Manual;
        Rectangle? saved = LoadSavedBounds();
        if (saved.HasValue)
        {
            Size = new Size(Math.Max(MinimumSize.Width, saved.Value.Width), Math.Max(MinimumSize.Height, saved.Value.Height));
            Location = new Point(saved.Value.X, saved.Value.Y);
        }
        else
        {
            Size = new Size(width, height);
            Location = new Point(
                Math.Max(workingArea.Left, workingArea.Right - width - 16),
                workingArea.Top + Math.Max(14, (workingArea.Height - height) / 2));
        }

        _appIcon = CreateBrandIcon();
        Icon = _appIcon;
        BackColor = GetSurfaceColor(_isDark);

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = GetSurfaceColor(_isDark)
        };
        Controls.Add(_webView);

        _retryTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _retryTimer.Tick += (_, _) => RetryNavigation();

        var menu = new ContextMenuStrip();
        var toggleItem = new ToolStripMenuItem("显示 / 隐藏侧边窗 (Ctrl+Alt+H)");
        toggleItem.Click += (_, _) => ToggleVisibility();

        _pinMenuItem = new ToolStripMenuItem("窗口置顶 (Always on Top)")
        {
            Checked = false
        };
        _pinMenuItem.Click += (_, _) => SetPinned(!TopMost);

        var refreshItem = new ToolStripMenuItem("刷新面板");
        refreshItem.Click += (_, _) => NavigateToTarget();

        var exitItem = new ToolStripMenuItem("退出窗口");
        exitItem.Click += (_, _) => ExitApplication();

        menu.Items.Add(toggleItem);
        menu.Items.Add(_pinMenuItem);
        menu.Items.Add(refreshItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(exitItem);

        _trayIcon = new NotifyIcon
        {
            Icon = _appIcon,
            Text = "Local Master Hub (Ctrl+Alt+H)",
            Visible = true,
            ContextMenuStrip = menu
        };
        _trayIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                ToggleVisibility();
            }
        };

        SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
        ResizeEnd += (_, _) => SaveBounds();
        FormClosing += OnPanelFormClosing;
        Shown += async (_, _) => await InitializeWebViewAsync();
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyDarkTitleBar(_isDark);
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
            try
            {
                UnregisterHotKey(Handle, HotkeyId);
            }
            catch
            {
                // Ignore unregister failure during teardown
            }
            _hotkeyRegistered = false;
        }
        base.OnHandleDestroyed(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (_wmShow != 0 && m.Msg == (int)_wmShow)
        {
            ShowAndFocus();
            return;
        }
        if (m.Msg == WmHotkey && m.WParam == new IntPtr(HotkeyId))
        {
            if (Visible && WindowState != FormWindowState.Minimized && GetForegroundWindow() == Handle)
            {
                Hide();
            }
            else
            {
                ShowAndFocus();
            }
            return;
        }
        base.WndProc(ref m);
    }

    private void OnPanelFormClosing(object? sender, FormClosingEventArgs e)
    {
        SaveBounds();
        if (!_allowRealExit && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
            return;
        }

        _retryTimer.Stop();
        _trayIcon.Visible = false;
    }

    private void OnUserPreferenceChanged(object? sender, UserPreferenceChangedEventArgs e)
    {
        if (_themeOverridden || IsDisposed || !IsHandleCreated) return;
        bool sysDark = DetectSystemDarkMode();
        if (sysDark == _isDark) return;
        BeginInvoke(() => ApplyTheme(sysDark, fromWeb: false));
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
            MessageBox.Show(
                $"WebView2 初始化失败：{ex.Message}",
                "Local Master Hub",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error);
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
            if (!_showingErrorPage)
            {
                _retryTimer.Stop();
                PostPinState();
            }
            return;
        }

        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;

        _showingErrorPage = true;
        _webView.CoreWebView2.NavigateToString(BuildRetryHtml(_isDark, _targetUrl, e.WebErrorStatus.ToString()));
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
                case "togglePin":
                    SetPinned(!TopMost);
                    break;
                case "setTheme":
                    if (doc.RootElement.TryGetProperty("dark", out JsonElement darkProp) &&
                        (darkProp.ValueKind == JsonValueKind.True || darkProp.ValueKind == JsonValueKind.False))
                    {
                        ApplyTheme(darkProp.GetBoolean(), fromWeb: true);
                    }
                    break;
                case "setStatus":
                    int activeCount = doc.RootElement.TryGetProperty("activeCount", out JsonElement acProp) && acProp.TryGetInt32(out int acVal) ? acVal : 0;
                    int totalCalls = doc.RootElement.TryGetProperty("totalCalls", out JsonElement tcProp) && tcProp.TryGetInt32(out int tcVal) ? tcVal : 0;
                    string toolName = doc.RootElement.TryGetProperty("tool", out JsonElement tnProp) && tnProp.ValueKind == JsonValueKind.String ? (tnProp.GetString() ?? "") : "";
                    ApplyLiveStatusTitle(activeCount, toolName, totalCalls);
                    break;
                case "retry":
                    RetryNavigation();
                    break;
            }
        }
        catch
        {
            // Ignore malformed messages from page
        }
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

    private void SetPinned(bool pinned)
    {
        TopMost = pinned;
        _pinMenuItem.Checked = pinned;
        PostPinState();
    }

    private void PostPinState()
    {
        if (!_webViewReady || _webView.CoreWebView2 is null || _showingErrorPage) return;
        string payload = JsonSerializer.Serialize(new { type = "pinState", pinned = TopMost });
        _webView.CoreWebView2.PostWebMessageAsJson(payload);
    }

    private void ApplyTheme(bool dark, bool fromWeb)
    {
        _isDark = dark;
        if (fromWeb) _themeOverridden = true;
        Color bg = GetSurfaceColor(dark);
        BackColor = bg;
        _webView.DefaultBackgroundColor = bg;
        ApplyDarkTitleBar(dark);
    }

    private void ApplyDarkTitleBar(bool dark)
    {
        if (!IsHandleCreated) return;
        int flag = dark ? 1 : 0;
        if (DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkMode, ref flag, sizeof(int)) != 0)
        {
            DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkModeBefore20H1, ref flag, sizeof(int));
        }
    }

    private void ToggleVisibility()
    {
        if (Visible && WindowState != FormWindowState.Minimized)
        {
            Hide();
        }
        else
        {
            ShowAndFocus();
        }
    }

    private void ShowAndFocus()
    {
        Show();
        WindowState = FormWindowState.Normal;
        BringToFront();
        Activate();
        SetForegroundWindow(Handle);
    }

    private void ApplyLiveStatusTitle(int activeCount, string toolName, int totalCalls)
    {
        if (IsDisposed) return;
        string cleanTool = toolName.Length > 26 ? toolName[..26] : toolName;
        string winTitle = activeCount > 0
            ? (string.IsNullOrEmpty(cleanTool) ? $"⚡ 执行中 ({activeCount}) — Local Master Hub" : $"⚡ 执行中 ({activeCount}) · {cleanTool} — Local Master Hub")
            : (totalCalls > 0 ? $"Local Master Hub · 就绪 ({totalCalls} 次)" : "Local Master Hub");
        if (Text != winTitle) Text = winTitle;
        string trayText = activeCount > 0
            ? $"Local Master Hub · 执行中({activeCount}) {cleanTool}"
            : $"Local Master Hub (Ctrl+Alt+H) · {totalCalls}次";
        if (trayText.Length > 63) trayText = trayText[..63];
        if (_trayIcon.Text != trayText) _trayIcon.Text = trayText;
    }

    private static string GetBoundsFilePath() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GeminiLocalMasterHub", "panel-bounds.json");

    private static Rectangle? LoadSavedBounds()
    {
        try
        {
            string p = GetBoundsFilePath();
            if (!File.Exists(p)) return null;
            using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(p));
            var r = doc.RootElement;
            int x = r.GetProperty("x").GetInt32();
            int y = r.GetProperty("y").GetInt32();
            int w = r.GetProperty("w").GetInt32();
            int h = r.GetProperty("h").GetInt32();
            if (w < 420 || h < 580 || w > 1800 || h > 1600) return null;
            var rect = new Rectangle(x, y, w, h);
            foreach (Screen s in Screen.AllScreens)
            {
                Rectangle inter = Rectangle.Intersect(s.WorkingArea, rect);
                if (inter.Width >= 200 && inter.Height >= 200) return rect;
            }
        }
        catch { }
        return null;
    }

    private void SaveBounds()
    {
        try
        {
            if (WindowState != FormWindowState.Normal || Width < 420 || Height < 580) return;
            string p = GetBoundsFilePath();
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            File.WriteAllText(p, JsonSerializer.Serialize(new { x = Left, y = Top, w = Width, h = Height }));
        }
        catch { }
    }

    private void ExitApplication()
    {
        _allowRealExit = true;
        _retryTimer.Stop();
        _trayIcon.Visible = false;
        Application.Exit();
    }

    private static Color GetSurfaceColor(bool dark) =>
        dark ? Color.FromArgb(24, 24, 28) : Color.FromArgb(244, 244, 246);

    private static bool DetectSystemDarkMode()
    {
        try
        {
            using RegistryKey? key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            object? val = key?.GetValue("AppsUseLightTheme");
            if (val is int intVal) return intVal == 0;
        }
        catch
        {
            // Default to light if registry read fails
        }
        return false;
    }

    private static Icon CreateBrandIcon()
    {
        using var bmp = new Bitmap(32, 32);
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);

            using var path = CreateRoundedRect(new RectangleF(1.5f, 1.5f, 29f, 29f), 8f);
            using var bgBrush = new SolidBrush(Color.FromArgb(30, 34, 44));
            using var borderPen = new Pen(Color.FromArgb(72, 82, 102), 1.4f);
            g.FillPath(bgBrush, path);
            g.DrawPath(borderPen, path);

            using var glowBrush = new SolidBrush(Color.FromArgb(70, 16, 185, 129));
            g.FillEllipse(glowBrush, 7.5f, 7.5f, 17f, 17f);

            using var dotBrush = new SolidBrush(Color.FromArgb(34, 197, 94));
            g.FillEllipse(dotBrush, 10.5f, 10.5f, 11f, 11f);
        }

        IntPtr hIcon = bmp.GetHicon();
        try
        {
            using var temp = Icon.FromHandle(hIcon);
            return (Icon)temp.Clone();
        }
        finally
        {
            DestroyIcon(hIcon);
        }
    }

    private static GraphicsPath CreateRoundedRect(RectangleF rect, float radius)
    {
        float d = radius * 2f;
        var path = new GraphicsPath();
        path.AddArc(rect.X, rect.Y, d, d, 180, 90);
        path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
        path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
        path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    private static string BuildRetryHtml(bool dark, string url, string reason)
    {
        string bg = dark ? "#18181c" : "#f4f4f6";
        string card = dark ? "#222227" : "#ffffff";
        string line = dark ? "#32323a" : "#e3e3e8";
        string fg = dark ? "#ededf2" : "#1c1c21";
        string muted = dark ? "#8b8b96" : "#7f7f88";
        string accent = dark ? "#6fd99b" : "#189a58";
        string safeUrl = System.Net.WebUtility.HtmlEncode(url);
        string safeReason = System.Net.WebUtility.HtmlEncode(reason);

        return $$"""
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  html,body{margin:0;height:100%;background:{{bg}};color:{{fg}};font-family:"Segoe UI","Microsoft YaHei UI",sans-serif;display:flex;align-items:center;justify-content:center}
  .box{width:290px;padding:18px;border-radius:12px;background:{{card}};border:1px solid {{line}};text-align:center}
  .dot{width:10px;height:10px;border-radius:50%;background:{{accent}};display:inline-block;margin-right:6px;vertical-align:middle}
  h1{margin:0 0 8px;font-size:14px;font-weight:600}
  p{margin:0 0 12px;font-size:12px;color:{{muted}};word-break:break-all}
  button{border:0;border-radius:8px;padding:7px 14px;background:{{accent}};color:#111;font:600 12px/1 sans-serif;cursor:pointer}
</style>
</head>
<body>
  <div class="box">
    <h1><span class="dot"></span>等待 Local Master Hub 就绪</h1>
    <p>{{safeUrl}}<br>状态：{{safeReason}} · 每 2 秒自动重连</p>
    <button type="button" onclick="window.chrome&&window.chrome.webview&&window.chrome.webview.postMessage({type:'retry'})">立即重试</button>
  </div>
</body>
</html>
""";
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            SystemEvents.UserPreferenceChanged -= OnUserPreferenceChanged;
            _retryTimer.Dispose();
            _trayIcon.Visible = false;
            _trayIcon.ContextMenuStrip?.Dispose();
            _trayIcon.Dispose();
            _webView.Dispose();
            _appIcon.Dispose();
        }
        base.Dispose(disposing);
    }
}
