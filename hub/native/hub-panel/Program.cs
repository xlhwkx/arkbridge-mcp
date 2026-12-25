using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Reflection;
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
    private const string DefaultUrl = "http://127.0.0.1:28791/island";
    private const string DefaultDrawerUrl = "http://127.0.0.1:28791/";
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

        bool useDrawer = args.Any(a => a.Equals("--drawer", StringComparison.OrdinalIgnoreCase));
        string targetUrl = ParseTargetUrl(args, useDrawer ? DefaultDrawerUrl : DefaultUrl);

        ApplicationConfiguration.Initialize();
        Form mainForm = useDrawer
            ? new HubPanelForm(targetUrl, wmShow)
            : new DynamicIslandForm(targetUrl, wmShow);
        Application.Run(mainForm);
        GC.KeepAlive(singleInstance);
    }

    private static string ParseTargetUrl(string[] args, string fallbackUrl)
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

        return fallbackUrl;
    }
}

internal sealed class PanelSettings
{
    public int WidthDip { get; set; } = HubPanelForm.DefaultExpandedWidthDip;
    public bool HoverOpen { get; set; } = true;
    public bool Pinned { get; set; }
    public bool DockedRight { get; set; } = true;
}

internal sealed class HubPanelForm : Form
{
    public const int DefaultExpandedWidthDip = 420;
    public const int MinExpandedWidthDip = 360;
    public const int MaxExpandedWidthDip = 680;

    private const int DwmwaExtendedFrameBounds = 9;
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaUseImmersiveDarkModeBefore20H1 = 19;
    private const uint ModAlt = 0x0001;
    private const uint ModControl = 0x0002;
    private const uint ModNoRepeat = 0x4000;
    private const uint VkH = 0x48;
    private const int WmHotkey = 0x0312;
    private const int WmSizing = 0x0214;
    private const int WmNcLButtonDown = 0x00A1;
    private const int HtLeft = 10;
    private const int HotkeyId = 0x4848;
    private const uint SwpNoZOrder = 0x0004;
    private const uint SwpNoActivate = 0x0010;
    private const int SlideDurationMs = 160;
    private const int CollapseCooldownMs = 480;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT pvAttribute, int cbAttribute);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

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

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool ReleaseCapture();

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    private readonly string _targetUrl;
    private readonly uint _wmShow;
    private readonly Panel _resizeGrip;
    private readonly WebView2 _webView;
    private readonly NotifyIcon _trayIcon;
    private readonly ContextMenuStrip _trayMenu;
    private readonly ToolStripMenuItem _pinMenuItem;
    private readonly ToolStripMenuItem _hoverOpenMenuItem;
    private readonly Icon _appIcon;
    private readonly EdgeHandleForm _edgeHandle;
    private readonly System.Windows.Forms.Timer _retryTimer;
    private readonly System.Windows.Forms.Timer _slideTimer;

    private int _expandedWidthDip;
    private bool _hoverOpenEnabled;
    private bool _isExpanded = true;
    private bool _allowRealExit;
    private bool _isDark = true;
    private bool _gripHovered;
    private bool _themeOverridden;
    private bool _showingErrorPage;
    private bool _webViewReady;
    private bool _hotkeyRegistered;
    private bool _initialFrameMeasured;

    private int _padLeft;
    private int _padRight;
    private int _padBottom;

    private bool _animActive;
    private bool _animExpanding;
    private long _animStartTick;
    private int _animStartX;
    private int _animTargetX;
    private int _animY;
    private int _animW;
    private int _animH;
    private DateTime _collapseCooldownUntilUtc = DateTime.MinValue;

    public HubPanelForm(string targetUrl, uint wmShow)
    {
        _targetUrl = targetUrl;
        _wmShow = wmShow;
        _isDark = true;

        PanelSettings saved = LoadSettings();
        _expandedWidthDip = Math.Clamp(saved.WidthDip, MinExpandedWidthDip, MaxExpandedWidthDip);
        _hoverOpenEnabled = saved.HoverOpen;

        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.Manual;
        Text = "Local Master Hub";

        _appIcon = LoadEmbeddedBrandIcon();
        Icon = _appIcon;
        BackColor = GetSurfaceColor(_isDark);
        TopMost = saved.Pinned;

        Rectangle wa = GetTargetWorkingArea();
        int initialW = ScaleDip(_expandedWidthDip);
        MinimumSize = new Size(ScaleDip(MinExpandedWidthDip), Math.Min(540, wa.Height));
        MaximumSize = new Size(ScaleDip(MaxExpandedWidthDip) + 32, Math.Max(wa.Height + 32, 1800));
        Size = new Size(initialW, wa.Height);
        Location = new Point(Math.Max(wa.Left, wa.Right - initialW), wa.Top);

        _resizeGrip = new Panel
        {
            Dock = DockStyle.Left,
            Width = Math.Max(4, ScaleDip(4)),
            Cursor = Cursors.SizeWE,
            BackColor = GetSurfaceColor(_isDark)
        };
        _resizeGrip.Paint += (_, pe) =>
        {
            using var b = new SolidBrush(GetGripColor(_isDark, _gripHovered));
            pe.Graphics.FillRectangle(b, 0, 0, _gripHovered ? 2 : 1, _resizeGrip.Height);
        };
        _resizeGrip.MouseEnter += (_, _) => { _gripHovered = true; _resizeGrip.Invalidate(); };
        _resizeGrip.MouseLeave += (_, _) => { _gripHovered = false; _resizeGrip.Invalidate(); };
        _resizeGrip.MouseDown += (_, e) =>
        {
            if (e.Button == MouseButtons.Left && IsHandleCreated)
            {
                ReleaseCapture();
                SendMessage(Handle, WmNcLButtonDown, new IntPtr(HtLeft), IntPtr.Zero);
            }
        };

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = GetSurfaceColor(_isDark)
        };
        Controls.Add(_webView);
        Controls.Add(_resizeGrip);

        _retryTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _retryTimer.Tick += (_, _) => RetryNavigation();

        _slideTimer = new System.Windows.Forms.Timer { Interval = 15 };
        _slideTimer.Tick += OnSlideTick;

        _trayMenu = new ContextMenuStrip();
        var toggleItem = new ToolStripMenuItem("展开 / 缩回右侧抽屉 (Ctrl+Alt+H)");
        toggleItem.Click += (_, _) => ToggleExpandCollapse();

        _hoverOpenMenuItem = new ToolStripMenuItem("鼠标移入右侧自动展开")
        {
            Checked = _hoverOpenEnabled
        };
        _hoverOpenMenuItem.Click += (_, _) => SetHoverOpen(!_hoverOpenEnabled);

        _pinMenuItem = new ToolStripMenuItem("窗口置顶 (Always on Top)")
        {
            Checked = TopMost
        };
        _pinMenuItem.Click += (_, _) => SetPinned(!TopMost);

        var refreshItem = new ToolStripMenuItem("刷新面板");
        refreshItem.Click += (_, _) => NavigateToTarget();

        var exitItem = new ToolStripMenuItem("退出窗口");
        exitItem.Click += (_, _) => ExitApplication();

        _trayMenu.Items.Add(toggleItem);
        _trayMenu.Items.Add(_hoverOpenMenuItem);
        _trayMenu.Items.Add(_pinMenuItem);
        _trayMenu.Items.Add(refreshItem);
        _trayMenu.Items.Add(new ToolStripSeparator());
        _trayMenu.Items.Add(exitItem);

        _trayIcon = new NotifyIcon
        {
            Icon = _appIcon,
            Text = "Local Master Hub (Ctrl+Alt+H)",
            Visible = true,
            ContextMenuStrip = _trayMenu
        };
        _trayIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                ToggleExpandCollapse();
            }
        };

        _edgeHandle = new EdgeHandleForm(
            _isDark,
            _hoverOpenEnabled,
            _trayMenu,
            canAutoExpand: () => DateTime.UtcNow >= _collapseCooldownUntilUtc,
            onExpandRequested: () => ExpandFromEdge(animated: true));

        SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
        SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;
        ResizeEnd += OnPanelResizeEnd;
        FormClosing += OnPanelFormClosing;
        Shown += async (_, _) =>
        {
            if (!_initialFrameMeasured)
            {
                _initialFrameMeasured = true;
                MeasureInvisibleFramePadding();
                SnapToRightEdge();
            }
            await InitializeWebViewAsync();
        };
    }

    private int ScaleDip(int dip) => Math.Max(1, (int)Math.Round(dip * (DeviceDpi / 96.0)));

    private Rectangle GetTargetWorkingArea()
    {
        Screen? screen = IsHandleCreated ? Screen.FromHandle(Handle) : Screen.PrimaryScreen;
        return (screen ?? Screen.PrimaryScreen)?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080);
    }

    private void MeasureInvisibleFramePadding()
    {
        if (!IsHandleCreated) return;
        try
        {
            if (GetWindowRect(Handle, out RECT win) &&
                DwmGetWindowAttribute(Handle, DwmwaExtendedFrameBounds, out RECT vis, Marshal.SizeOf<RECT>()) == 0)
            {
                int pl = Math.Clamp(vis.Left - win.Left, 0, 16);
                int pr = Math.Clamp(win.Right - vis.Right, 0, 16);
                int pb = Math.Clamp(win.Bottom - vis.Bottom, 0, 16);
                if (pl > 0 || pr > 0 || pb > 0)
                {
                    _padLeft = pl;
                    _padRight = pr;
                    _padBottom = pb;
                }
            }
        }
        catch
        {
            // Keep safe 0 padding fallback
        }
    }

    private Rectangle ComputeDockedWindowBounds(Rectangle wa)
    {
        int visW = Math.Clamp(ScaleDip(_expandedWidthDip), ScaleDip(MinExpandedWidthDip), Math.Min(wa.Width, ScaleDip(MaxExpandedWidthDip)));
        int winW = visW + _padLeft + _padRight;
        int winH = wa.Height + _padBottom;
        int winX = wa.Right - visW - _padLeft;
        int winY = wa.Top;
        return new Rectangle(winX, winY, winW, winH);
    }

    private void SnapToRightEdge()
    {
        if (IsDisposed) return;
        Rectangle wa = GetTargetWorkingArea();
        MinimumSize = new Size(ScaleDip(MinExpandedWidthDip) + _padLeft + _padRight, Math.Min(540, wa.Height));
        MaximumSize = new Size(ScaleDip(MaxExpandedWidthDip) + _padLeft + _padRight + 8, Math.Max(wa.Height + _padBottom + 16, 1800));
        Rectangle target = ComputeDockedWindowBounds(wa);
        if (IsHandleCreated)
        {
            SetWindowPos(Handle, IntPtr.Zero, target.X, target.Y, target.Width, target.Height, SwpNoZOrder | SwpNoActivate);
        }
        else
        {
            Bounds = target;
        }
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
            ExpandFromEdge(animated: !_isExpanded);
            return;
        }

        if (m.Msg == WmHotkey && m.WParam == new IntPtr(HotkeyId))
        {
            if (_isExpanded && Visible && WindowState != FormWindowState.Minimized && GetForegroundWindow() == Handle)
            {
                CollapseToEdge(animated: true);
            }
            else
            {
                ExpandFromEdge(animated: !_isExpanded);
            }
            return;
        }

        if (m.Msg == WmSizing && !_animActive && m.LParam != IntPtr.Zero)
        {
            try
            {
                RECT rc = Marshal.PtrToStructure<RECT>(m.LParam);
                Rectangle wa = GetTargetWorkingArea();
                int minWinW = ScaleDip(MinExpandedWidthDip) + _padLeft + _padRight;
                int maxWinW = Math.Min(wa.Width, ScaleDip(MaxExpandedWidthDip)) + _padLeft + _padRight;
                int rightEdge = wa.Right + _padRight;
                int clampedW = Math.Clamp(rightEdge - rc.Left, minWinW, maxWinW);
                rc.Top = wa.Top;
                rc.Bottom = wa.Bottom + _padBottom;
                rc.Right = rightEdge;
                rc.Left = rightEdge - clampedW;
                Marshal.StructureToPtr(rc, m.LParam, false);
                m.Result = new IntPtr(1);
                return;
            }
            catch
            {
                // Fall back to default sizing on unexpected LParam
            }
        }

        base.WndProc(ref m);
    }

    private void OnPanelResizeEnd(object? sender, EventArgs e)
    {
        if (_animActive || !_isExpanded || !Visible || WindowState != FormWindowState.Normal) return;
        MeasureInvisibleFramePadding();
        int visibleW = Math.Max(1, Width - _padLeft - _padRight);
        double scale = Math.Max(0.5, DeviceDpi / 96.0);
        _expandedWidthDip = Math.Clamp((int)Math.Round(visibleW / scale), MinExpandedWidthDip, MaxExpandedWidthDip);
        SnapToRightEdge();
        SaveSettings();
    }

    private void OnPanelFormClosing(object? sender, FormClosingEventArgs e)
    {
        SaveSettings();
        if (!_allowRealExit && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            CollapseToEdge(animated: true);
            return;
        }

        _slideTimer.Stop();
        _retryTimer.Stop();
        _edgeHandle.HideHandle();
        _trayIcon.Visible = false;
    }

    private void OnUserPreferenceChanged(object? sender, UserPreferenceChangedEventArgs e)
    {
        if (_themeOverridden || IsDisposed || !IsHandleCreated) return;
        bool sysDark = DetectSystemDarkMode();
        if (sysDark == _isDark) return;
        BeginInvoke(() => ApplyTheme(sysDark, fromWeb: false));
    }

    private void OnDisplaySettingsChanged(object? sender, EventArgs e)
    {
        if (IsDisposed || !IsHandleCreated) return;
        BeginInvoke(() =>
        {
            if (IsDisposed) return;
            if (_isExpanded && Visible)
            {
                MeasureInvisibleFramePadding();
                SnapToRightEdge();
            }
            else if (!_isExpanded)
            {
                _edgeHandle.ShowDocked(GetTargetWorkingArea());
            }
        });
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
                PostDockState();
            }
            return;
        }

        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;

        _showingErrorPage = true;
        _edgeHandle.UpdateLiveStatus("offline", 0);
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
                case "collapse":
                    CollapseToEdge(animated: true);
                    break;
                case "setHoverOpen":
                    if (doc.RootElement.TryGetProperty("enabled", out JsonElement hoProp) &&
                        (hoProp.ValueKind == JsonValueKind.True || hoProp.ValueKind == JsonValueKind.False))
                    {
                        SetHoverOpen(hoProp.GetBoolean());
                    }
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
                    string liveState = doc.RootElement.TryGetProperty("state", out JsonElement stProp) && stProp.ValueKind == JsonValueKind.String
                        ? (stProp.GetString() ?? (activeCount > 0 ? "busy" : "ok"))
                        : (activeCount > 0 ? "busy" : "ok");
                    ApplyLiveStatusTitle(activeCount, toolName, totalCalls, liveState);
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
        SaveSettings();
        PostDockState();
    }

    private void SetHoverOpen(bool enabled)
    {
        _hoverOpenEnabled = enabled;
        _hoverOpenMenuItem.Checked = enabled;
        _edgeHandle.SetHoverOpenEnabled(enabled);
        SaveSettings();
        PostDockState();
    }

    private void PostDockState()
    {
        if (!_webViewReady || _webView.CoreWebView2 is null || _showingErrorPage) return;
        string pinPayload = JsonSerializer.Serialize(new { type = "pinState", pinned = TopMost });
        string dockPayload = JsonSerializer.Serialize(new
        {
            type = "dockState",
            pinned = TopMost,
            hoverOpen = _hoverOpenEnabled,
            expanded = _isExpanded
        });
        _webView.CoreWebView2.PostWebMessageAsJson(pinPayload);
        _webView.CoreWebView2.PostWebMessageAsJson(dockPayload);
    }

    private void ApplyTheme(bool dark, bool fromWeb)
    {
        _isDark = dark;
        if (fromWeb) _themeOverridden = true;
        Color bg = GetSurfaceColor(dark);
        BackColor = bg;
        _webView.DefaultBackgroundColor = bg;
        _resizeGrip.BackColor = bg;
        _resizeGrip.Invalidate();
        ApplyDarkTitleBar(dark);
        _edgeHandle.SetTheme(dark);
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

    private void ToggleExpandCollapse()
    {
        if (_isExpanded && Visible && WindowState != FormWindowState.Minimized)
        {
            CollapseToEdge(animated: true);
        }
        else
        {
            ExpandFromEdge(animated: true);
        }
    }

    private void ExpandFromEdge(bool animated)
    {
        if (IsDisposed) return;
        _slideTimer.Stop();
        _animActive = false;
        _edgeHandle.HideHandle();

        Rectangle wa = GetTargetWorkingArea();
        Rectangle target = ComputeDockedWindowBounds(wa);
        _isExpanded = true;

        if (!animated || !IsHandleCreated)
        {
            SetWindowPos(Handle, IntPtr.Zero, target.X, target.Y, target.Width, target.Height, SwpNoZOrder | SwpNoActivate);
            Show();
            WindowState = FormWindowState.Normal;
            MeasureInvisibleFramePadding();
            SnapToRightEdge();
            BringToFront();
            Activate();
            SetForegroundWindow(Handle);
            PostDockState();
            return;
        }

        int startX = Visible ? Left : Math.Max(target.X, wa.Right - Math.Max(28, ScaleDip(24)));
        SetWindowPos(Handle, IntPtr.Zero, startX, target.Y, target.Width, target.Height, SwpNoZOrder | SwpNoActivate);
        Show();
        WindowState = FormWindowState.Normal;
        BringToFront();
        Activate();
        SetForegroundWindow(Handle);

        if (Math.Abs(startX - target.X) <= 4)
        {
            SnapToRightEdge();
            PostDockState();
            return;
        }

        _animExpanding = true;
        _animStartX = startX;
        _animTargetX = target.X;
        _animY = target.Y;
        _animW = target.Width;
        _animH = target.Height;
        _animStartTick = Environment.TickCount64;
        _animActive = true;
        _slideTimer.Start();
        PostDockState();
    }

    private void CollapseToEdge(bool animated)
    {
        if (IsDisposed) return;
        _slideTimer.Stop();
        _animActive = false;
        _collapseCooldownUntilUtc = DateTime.UtcNow.AddMilliseconds(CollapseCooldownMs);
        _isExpanded = false;
        PostDockState();

        Rectangle wa = GetTargetWorkingArea();
        if (!animated || !Visible || !IsHandleCreated)
        {
            Hide();
            _edgeHandle.ShowDocked(wa);
            return;
        }

        _animExpanding = false;
        _animStartX = Left;
        _animTargetX = wa.Right + 6;
        _animY = Top;
        _animW = Width;
        _animH = Height;
        _animStartTick = Environment.TickCount64;
        _animActive = true;
        _slideTimer.Start();
    }

    private void OnSlideTick(object? sender, EventArgs e)
    {
        if (!_animActive || IsDisposed || !IsHandleCreated)
        {
            _slideTimer.Stop();
            _animActive = false;
            return;
        }

        double elapsed = Math.Max(0, Environment.TickCount64 - _animStartTick);
        double t = Math.Min(1.0, elapsed / SlideDurationMs);
        double eased = 1.0 - Math.Pow(1.0 - t, 3.0);
        int curX = (int)Math.Round(_animStartX + (_animTargetX - _animStartX) * eased);

        SetWindowPos(Handle, IntPtr.Zero, curX, _animY, _animW, _animH, SwpNoZOrder | SwpNoActivate);

        if (t >= 1.0)
        {
            _slideTimer.Stop();
            _animActive = false;
            if (_animExpanding)
            {
                MeasureInvisibleFramePadding();
                SnapToRightEdge();
                PostDockState();
            }
            else
            {
                Hide();
                _edgeHandle.ShowDocked(GetTargetWorkingArea());
            }
        }
    }

    private void ApplyLiveStatusTitle(int activeCount, string toolName, int totalCalls, string liveState)
    {
        if (IsDisposed) return;
        string cleanTool = toolName.Length > 26 ? toolName[..26] : toolName;
        string winTitle = activeCount > 0
            ? (string.IsNullOrEmpty(cleanTool) ? $"执行中 ({activeCount}) — Local Master Hub" : $"执行中 ({activeCount}) · {cleanTool} — Local Master Hub")
            : (totalCalls > 0 ? $"Local Master Hub · 就绪 ({totalCalls} 次)" : "Local Master Hub");
        if (Text != winTitle) Text = winTitle;

        string trayText = activeCount > 0
            ? $"Local Master Hub · 执行中({activeCount}) {cleanTool}"
            : $"Local Master Hub (Ctrl+Alt+H) · {totalCalls}次";
        if (trayText.Length > 63) trayText = trayText[..63];
        if (_trayIcon.Text != trayText) _trayIcon.Text = trayText;

        _edgeHandle.UpdateLiveStatus(liveState, activeCount);
    }

    private static string GetBoundsFilePath() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GeminiLocalMasterHub", "panel-bounds.json");

    private static PanelSettings LoadSettings()
    {
        var cfg = new PanelSettings();
        try
        {
            string p = GetBoundsFilePath();
            if (!File.Exists(p)) return cfg;
            using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(p));
            JsonElement r = doc.RootElement;
            if (r.TryGetProperty("widthDip", out JsonElement wd) && wd.TryGetInt32(out int wdVal))
            {
                cfg.WidthDip = Math.Clamp(wdVal, MinExpandedWidthDip, MaxExpandedWidthDip);
            }
            if (r.TryGetProperty("hoverOpen", out JsonElement ho) &&
                (ho.ValueKind == JsonValueKind.True || ho.ValueKind == JsonValueKind.False))
            {
                cfg.HoverOpen = ho.GetBoolean();
            }
            if (r.TryGetProperty("pinned", out JsonElement pin) &&
                (pin.ValueKind == JsonValueKind.True || pin.ValueKind == JsonValueKind.False))
            {
                cfg.Pinned = pin.GetBoolean();
            }
        }
        catch
        {
            // Keep defaults on legacy or corrupt file
        }
        return cfg;
    }

    private void SaveSettings()
    {
        try
        {
            string p = GetBoundsFilePath();
            Directory.CreateDirectory(Path.GetDirectoryName(p)!);
            File.WriteAllText(p, JsonSerializer.Serialize(new
            {
                widthDip = _expandedWidthDip,
                hoverOpen = _hoverOpenEnabled,
                pinned = TopMost,
                dockedRight = true
            }));
        }
        catch
        {
            // Ignore write errors
        }
    }

    private void ExitApplication()
    {
        _allowRealExit = true;
        _slideTimer.Stop();
        _retryTimer.Stop();
        _edgeHandle.HideHandle();
        _trayIcon.Visible = false;
        Application.Exit();
    }

    private static Color GetSurfaceColor(bool dark) =>
        dark ? Color.FromArgb(14, 16, 21) : Color.FromArgb(243, 244, 248);

    private static Color GetGripColor(bool dark, bool hovered) =>
        hovered
            ? Color.FromArgb(99, 102, 241)
            : (dark ? Color.FromArgb(37, 40, 54) : Color.FromArgb(222, 224, 232));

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

    internal static Icon LoadEmbeddedBrandIcon()
    {
        try
        {
            using Stream? stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("HubPanel.app.ico");
            if (stream is not null)
            {
                using var loaded = new Icon(stream);
                return (Icon)loaded.Clone();
            }
        }
        catch
        {
            // Fall through to vector fallback icon
        }

        using var bmp = new Bitmap(32, 32);
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);
            using var bgBrush = new SolidBrush(Color.FromArgb(24, 24, 30));
            g.FillEllipse(bgBrush, 1, 1, 30, 30);
            using var dotBrush = new SolidBrush(Color.FromArgb(34, 197, 94));
            g.FillEllipse(dotBrush, 10, 10, 12, 12);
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
            SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
            _slideTimer.Dispose();
            _retryTimer.Dispose();
            _edgeHandle.Dispose();
            _trayIcon.Visible = false;
            _trayMenu.Dispose();
            _trayIcon.Dispose();
            _webView.Dispose();
            _appIcon.Dispose();
            Region?.Dispose();
        }
        base.Dispose(disposing);
    }
}

internal sealed class EdgeHandleForm : Form
{
    private const int WsExTopMost = 0x00000008;
    private const int WsExToolWindow = 0x00000080;
    private const int WsExNoActivate = 0x08000000;
    private const int IdleWidthDip = 10;
    private const int HoverWidthDip = 18;
    private const int HandleHeightDip = 96;
    private const int HoverDwellMs = 250;

    private readonly ContextMenuStrip _contextMenu;
    private readonly Func<bool> _canAutoExpand;
    private readonly Action _onExpandRequested;
    private readonly System.Windows.Forms.Timer _hoverTimer;
    private readonly System.Windows.Forms.Timer _pulseTimer;

    private Rectangle _workingArea;
    private bool _isDark;
    private bool _hoverOpenEnabled;
    private bool _isHovered;
    private string _status = "ok";
    private int _activeCount;
    private double _pulsePhase;

    public EdgeHandleForm(
        bool isDark,
        bool hoverOpenEnabled,
        ContextMenuStrip contextMenu,
        Func<bool> canAutoExpand,
        Action onExpandRequested)
    {
        _isDark = isDark;
        _hoverOpenEnabled = hoverOpenEnabled;
        _contextMenu = contextMenu;
        _canAutoExpand = canAutoExpand;
        _onExpandRequested = onExpandRequested;

        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        DoubleBuffered = true;
        Cursor = Cursors.Hand;
        Text = "Local Master Hub Handle";
        Opacity = 0.94;

        _hoverTimer = new System.Windows.Forms.Timer { Interval = HoverDwellMs };
        _hoverTimer.Tick += (_, _) =>
        {
            _hoverTimer.Stop();
            if (!Visible || !_hoverOpenEnabled || !_canAutoExpand()) return;
            if (Bounds.Contains(Cursor.Position))
            {
                _onExpandRequested();
            }
        };

        _pulseTimer = new System.Windows.Forms.Timer { Interval = 33 };
        _pulseTimer.Tick += (_, _) =>
        {
            if (!Visible || _status != "busy")
            {
                _pulseTimer.Stop();
                return;
            }
            _pulsePhase = (_pulsePhase + 0.19) % (Math.PI * 2.0);
            Invalidate();
        };

        MouseEnter += OnHandleMouseEnter;
        MouseLeave += OnHandleMouseLeave;
        MouseClick += OnHandleMouseClick;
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

    public void ShowDocked(Rectangle workingArea)
    {
        if (IsDisposed) return;
        _workingArea = workingArea;
        _isHovered = false;
        _hoverTimer.Stop();
        ApplyGeometry();
        if (!Visible) Show();
        TopMost = true;
        SyncPulseTimer();
        Invalidate();
    }

    public void HideHandle()
    {
        if (IsDisposed) return;
        _hoverTimer.Stop();
        _pulseTimer.Stop();
        _isHovered = false;
        if (Visible) Hide();
    }

    public void SetTheme(bool dark)
    {
        _isDark = dark;
        if (Visible) Invalidate();
    }

    public void SetHoverOpenEnabled(bool enabled)
    {
        _hoverOpenEnabled = enabled;
        if (!enabled) _hoverTimer.Stop();
    }

    public void UpdateLiveStatus(string status, int activeCount)
    {
        string normalized = string.IsNullOrWhiteSpace(status) ? (activeCount > 0 ? "busy" : "ok") : status.Trim().ToLowerInvariant();
        if (_status == normalized && _activeCount == activeCount) return;
        _status = normalized;
        _activeCount = activeCount;
        SyncPulseTimer();
        if (Visible) Invalidate();
    }

    private void SyncPulseTimer()
    {
        if (Visible && _status == "busy")
        {
            if (!_pulseTimer.Enabled) _pulseTimer.Start();
        }
        else if (_pulseTimer.Enabled)
        {
            _pulseTimer.Stop();
            _pulsePhase = 0;
        }
    }

    private void ApplyGeometry()
    {
        Rectangle wa = _workingArea.Width > 0 ? _workingArea : (Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1920, 1080));
        int w = ScaleDip(_isHovered ? HoverWidthDip : IdleWidthDip);
        int h = Math.Min(wa.Height - 40, ScaleDip(HandleHeightDip));
        int x = wa.Right - w;
        int y = wa.Top + (wa.Height - h) / 2;
        Bounds = new Rectangle(x, y, w, h);

        int r = Math.Min(w, ScaleDip(8));
        using var path = BuildLeftRoundedCapsule(w, h, r);
        Region? old = Region;
        Region = new Region(path);
        old?.Dispose();
    }

    private void OnHandleMouseEnter(object? sender, EventArgs e)
    {
        if (!_isHovered)
        {
            _isHovered = true;
            ApplyGeometry();
            Invalidate();
        }
        if (_hoverOpenEnabled && _canAutoExpand())
        {
            _hoverTimer.Stop();
            _hoverTimer.Start();
        }
    }

    private void OnHandleMouseLeave(object? sender, EventArgs e)
    {
        _hoverTimer.Stop();
        if (_isHovered)
        {
            _isHovered = false;
            ApplyGeometry();
            Invalidate();
        }
    }

    private void OnHandleMouseClick(object? sender, MouseEventArgs e)
    {
        _hoverTimer.Stop();
        if (e.Button == MouseButtons.Left)
        {
            _onExpandRequested();
        }
        else if (e.Button == MouseButtons.Right)
        {
            _contextMenu.Show(Cursor.Position);
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;

        int w = Width;
        int h = Height;
        int r = Math.Min(w, ScaleDip(8));

        Color bg = _isDark
            ? (_isHovered ? Color.FromArgb(38, 40, 52) : Color.FromArgb(26, 27, 34))
            : (_isHovered ? Color.FromArgb(238, 239, 246) : Color.FromArgb(248, 248, 251));
        Color border = _isHovered
            ? (_isDark ? Color.FromArgb(129, 140, 248) : Color.FromArgb(79, 70, 229))
            : (_isDark ? Color.FromArgb(58, 60, 74) : Color.FromArgb(208, 208, 218));

        using var bgPath = BuildLeftRoundedCapsule(w, h, r);
        using var bgBrush = new SolidBrush(bg);
        g.FillPath(bgBrush, bgPath);

        if (_status == "busy")
        {
            int trackTop = Math.Max(4, r);
            int trackH = Math.Max(16, h - trackTop * 2);
            float beamH = Math.Min(trackH, Math.Max(28f, ScaleDip(34)));
            float scanT = (float)(0.5 - 0.5 * Math.Cos(_pulsePhase));
            float beamTop = trackTop + scanT * Math.Max(1f, trackH - beamH);
            int barW = Math.Max(3, ScaleDip(3));
            var beamRect = new RectangleF(0f, beamTop, barW, beamH);
            using var laserBrush = new LinearGradientBrush(beamRect, Color.Transparent, Color.Transparent, LinearGradientMode.Vertical);
            var blend = new ColorBlend
            {
                Positions = new[] { 0f, 0.28f, 0.5f, 0.72f, 1f },
                Colors = new[]
                {
                    Color.FromArgb(0, 99, 102, 241),
                    Color.FromArgb(200, 99, 102, 241),
                    Color.FromArgb(255, 56, 189, 248),
                    Color.FromArgb(200, 99, 102, 241),
                    Color.FromArgb(0, 99, 102, 241)
                }
            };
            laserBrush.InterpolationColors = blend;
            g.FillRectangle(laserBrush, beamRect);
        }

        using var borderPen = new Pen(border, Math.Max(1f, DeviceDpi / 96f));
        g.DrawPath(borderPen, bgPath);

        // Live status dot
        float dotSize = Math.Max(5f, ScaleDip(5));
        float cx = w * 0.5f + (_isHovered ? 0.5f : 0f);
        float cy = _isHovered ? (h * 0.5f + ScaleDip(7)) : (h * 0.5f);

        Color dotColor = _status switch
        {
            "busy" => Color.FromArgb(129, 140, 248),
            "offline" or "err" => Color.FromArgb(239, 68, 68),
            _ => Color.FromArgb(34, 197, 94)
        };

        float auraBoost = _status == "busy" ? (float)(0.5 + 0.5 * Math.Sin(_pulsePhase)) : 0.35f;
        int auraAlpha = Math.Clamp((int)Math.Round(55 + auraBoost * 95), 35, 175);
        float auraSize = dotSize + ScaleDip(5) * (0.7f + 0.5f * auraBoost);
        using (var auraBrush = new SolidBrush(Color.FromArgb(auraAlpha, dotColor)))
        {
            g.FillEllipse(auraBrush, cx - auraSize / 2f, cy - auraSize / 2f, auraSize, auraSize);
        }
        if (_status == "busy")
        {
            float ringT = (float)((_pulsePhase / (Math.PI * 2.0)) % 1.0);
            float ringSize = dotSize + ScaleDip(11) * ringT;
            int ringAlpha = Math.Clamp((int)Math.Round((1f - ringT) * 190f), 0, 190);
            using var ringPen = new Pen(Color.FromArgb(ringAlpha, 56, 189, 248), Math.Max(1.2f, DeviceDpi / 96f));
            g.DrawEllipse(ringPen, cx - ringSize / 2f, cy - ringSize / 2f, ringSize, ringSize);
        }
        using (var dotBrush = new SolidBrush(dotColor))
        {
            g.FillEllipse(dotBrush, cx - dotSize / 2f, cy - dotSize / 2f, dotSize, dotSize);
        }

        // Subtle left-pointing chevron on hover
        if (_isHovered)
        {
            float chevY = h * 0.5f - ScaleDip(8);
            float arm = ScaleDip(3);
            Color chevColor = _isDark ? Color.FromArgb(215, 218, 235) : Color.FromArgb(65, 68, 86);
            using var chevPen = new Pen(chevColor, Math.Max(1.3f, 1.3f * (DeviceDpi / 96f)))
            {
                StartCap = LineCap.Round,
                EndCap = LineCap.Round,
                LineJoin = LineJoin.Round
            };
            g.DrawLines(chevPen, new[]
            {
                new PointF(cx + arm * 0.5f, chevY - arm),
                new PointF(cx - arm * 0.5f, chevY),
                new PointF(cx + arm * 0.5f, chevY + arm)
            });
        }
    }

    private static GraphicsPath BuildLeftRoundedCapsule(int w, int h, int radius)
    {
        int d = Math.Max(2, radius * 2);
        var path = new GraphicsPath();
        path.AddArc(0, 0, d, d, 180, 90);
        path.AddLine(radius, 0, w, 0);
        path.AddLine(w, 0, w, h);
        path.AddLine(w, h, radius, h);
        path.AddArc(0, h - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _hoverTimer.Dispose();
            _pulseTimer.Dispose();
            Region?.Dispose();
        }
        base.Dispose(disposing);
    }
}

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
    private const int MorphDurationMs = 180;
    private static readonly IntPtr HwndTopMost = new(-1);

    private const int IdleWidthDip = 368;
    private const int IdleHeightDip = 38;
    private const int BusyWidthDip = 456;
    private const int BusyHeightDip = 124;
    private const int ChartsWidthDip = 456;
    private const int ChartsHeightDip = 336;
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
    private readonly System.Windows.Forms.Timer _morphTimer;
    private readonly System.Windows.Forms.Timer _dragTimer;
    private readonly System.Windows.Forms.Timer _retryTimer;

    private string _mode = "idle";
    private int _anchorCenterX;
    private int _anchorTopY;
    private bool _hasSavedAnchor;
    private bool _webViewReady;
    private bool _showingErrorPage;
    private bool _hotkeyRegistered;
    private bool _allowRealExit;

    private bool _morphActive;
    private long _morphStartTick;
    private int _mStartX, _mStartY, _mStartW, _mStartH;
    private int _mTargetX, _mTargetY, _mTargetW, _mTargetH;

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

        (int initW, int initH) = GetModePixels("idle");
        Rectangle initBounds = ComputeAnchoredBounds(initW, initH);
        Bounds = initBounds;

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.Transparent
        };
        Controls.Add(_webView);

        _morphTimer = new System.Windows.Forms.Timer { Interval = 15 };
        _morphTimer.Tick += OnMorphTick;

        _dragTimer = new System.Windows.Forms.Timer { Interval = 15 };
        _dragTimer.Tick += OnDragTick;

        _retryTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        _retryTimer.Tick += (_, _) => RetryNavigation();

        _trayMenu = new ContextMenuStrip();
        var toggleItem = new ToolStripMenuItem("显示 / 隐藏灵动岛 (Ctrl+Alt+H)");
        toggleItem.Click += (_, _) => ToggleVisibility();

        var chartsItem = new ToolStripMenuItem("切换实时趋势双图");
        chartsItem.Click += (_, _) => ToggleChartsFromHost();

        var resetPosItem = new ToolStripMenuItem("归位到屏幕顶部居中");
        resetPosItem.Click += (_, _) => ResetAnchorToTopCenter();

        var openConsoleItem = new ToolStripMenuItem("在浏览器打开完整控制台");
        openConsoleItem.Click += (_, _) => OpenFullConsoleInBrowser();

        var exitItem = new ToolStripMenuItem("退出灵动岛");
        exitItem.Click += (_, _) => ExitApplication();

        _trayMenu.Items.Add(toggleItem);
        _trayMenu.Items.Add(chartsItem);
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
            ApplyImmediateModeGeometry(_mode);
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

    private (int W, int H) GetModePixels(string mode)
    {
        (int baseW, int baseH) = mode switch
        {
            "busy" or "echo-ok" or "echo-err" => (BusyWidthDip, BusyHeightDip),
            "charts" => (ChartsWidthDip, ChartsHeightDip),
            _ => (IdleWidthDip, IdleHeightDip)
        };
        return (ScaleDip(baseW + ShadowPadX * 2), ScaleDip(baseH + ShadowPadTop + ShadowPadBottom));
    }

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

    private void ApplyImmediateModeGeometry(string mode)
    {
        if (IsDisposed) return;
        (int w, int h) = GetModePixels(mode);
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

    private void MorphToMode(string rawMode)
    {
        string mode = string.IsNullOrWhiteSpace(rawMode) ? "idle" : rawMode.Trim().ToLowerInvariant();
        if (mode != "idle" && mode != "busy" && mode != "echo-ok" && mode != "echo-err" && mode != "charts")
        {
            mode = "idle";
        }
        _mode = mode;

        if (_dragging || IsDisposed) return;

        (int targetW, int targetH) = GetModePixels(mode);
        Rectangle target = ComputeAnchoredBounds(targetW, targetH);

        if (!Visible || !IsHandleCreated || (Math.Abs(Left - target.X) <= 2 && Math.Abs(Top - target.Y) <= 2 && Math.Abs(Width - target.Width) <= 2 && Math.Abs(Height - target.Height) <= 2))
        {
            _morphTimer.Stop();
            _morphActive = false;
            ApplyImmediateModeGeometry(mode);
            return;
        }

        _mStartX = Left;
        _mStartY = Top;
        _mStartW = Width;
        _mStartH = Height;
        _mTargetX = target.X;
        _mTargetY = target.Y;
        _mTargetW = target.Width;
        _mTargetH = target.Height;
        _morphStartTick = Environment.TickCount64;
        _morphActive = true;
        _morphTimer.Start();
    }

    private void OnMorphTick(object? sender, EventArgs e)
    {
        if (!_morphActive || _dragging || IsDisposed || !IsHandleCreated)
        {
            _morphTimer.Stop();
            _morphActive = false;
            return;
        }

        double elapsed = Math.Max(0, Environment.TickCount64 - _morphStartTick);
        double t = Math.Min(1.0, elapsed / MorphDurationMs);
        double eased = 1.0 - Math.Pow(1.0 - t, 3.0);

        int cx = (int)Math.Round(_mStartX + (_mTargetX - _mStartX) * eased);
        int cy = (int)Math.Round(_mStartY + (_mTargetY - _mStartY) * eased);
        int cw = (int)Math.Round(_mStartW + (_mTargetW - _mStartW) * eased);
        int ch = (int)Math.Round(_mStartH + (_mTargetH - _mStartH) * eased);

        SetWindowPos(Handle, HwndTopMost, cx, cy, cw, ch, SwpNoActivate);

        if (t >= 1.0)
        {
            _morphTimer.Stop();
            _morphActive = false;
        }
    }

    private void StartHostDrag()
    {
        if (IsDisposed || !Visible || !IsHandleCreated) return;
        _morphTimer.Stop();
        _morphActive = false;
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
        MorphToMode(_mode);
    }

    private void ToggleVisibility()
    {
        if (IsDisposed) return;
        if (Visible)
        {
            _morphTimer.Stop();
            _morphActive = false;
            Hide();
        }
        else
        {
            Show();
            ApplyImmediateModeGeometry(_mode);
        }
    }

    private void ToggleChartsFromHost()
    {
        if (!Visible)
        {
            Show();
            ApplyImmediateModeGeometry(_mode);
        }
        if (_webViewReady && _webView.CoreWebView2 is not null && !_showingErrorPage)
        {
            _webView.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new { type = "toggleCharts" }));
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
            ApplyImmediateModeGeometry(_mode);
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
            ApplyImmediateModeGeometry(_mode);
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
        _morphTimer.Stop();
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
        MorphToMode("idle");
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
                case "islandMode":
                    if (doc.RootElement.TryGetProperty("mode", out JsonElement modeProp) && modeProp.ValueKind == JsonValueKind.String)
                    {
                        MorphToMode(modeProp.GetString() ?? "idle");
                    }
                    break;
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
        _morphTimer.Stop();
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
            _morphTimer.Dispose();
            _dragTimer.Dispose();
            _retryTimer.Dispose();
            _trayIcon.Visible = false;
            _trayMenu.Dispose();
            _trayIcon.Dispose();
            _webView.Dispose();
            _appIcon.Dispose();
            Region?.Dispose();
        }
        base.Dispose(disposing);
    }
}
