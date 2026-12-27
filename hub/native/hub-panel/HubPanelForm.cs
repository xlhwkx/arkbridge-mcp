using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;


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
        Text = "ArkBridge Studio";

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
            Text = "ArkBridge Studio (Ctrl+Alt+H)",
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
                "ArkBridge Studio",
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
            ? (string.IsNullOrEmpty(cleanTool) ? $"执行中 ({activeCount}) — ArkBridge Studio" : $"执行中 ({activeCount}) · {cleanTool} — ArkBridge Studio")
            : (totalCalls > 0 ? $"ArkBridge Studio · 就绪 ({totalCalls} 次)" : "ArkBridge Studio");
        if (Text != winTitle) Text = winTitle;

        string trayText = activeCount > 0
            ? $"ArkBridge · 执行中({activeCount}) {cleanTool}"
            : $"ArkBridge Studio (Ctrl+Alt+H) · {totalCalls}次";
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

    internal static Icon LoadEmbeddedBrandIcon() => LoadEmbeddedBrandIcon(32);

    internal static Icon LoadEmbeddedBrandIcon(int preferredSize)
    {
        try
        {
            using Stream? stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("HubPanel.app.ico");
            if (stream is not null)
            {
                using var loaded = new Icon(stream, preferredSize, preferredSize);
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
    <h1><span class="dot"></span>等待 ArkBridge Studio 就绪</h1>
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
