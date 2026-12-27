using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace Win32FastWorker;

internal sealed class OverlayItem
{
    public string Kind = "box"; // box | circle | arrow | label
    public int X;
    public int Y;
    public int W;
    public int H;
    public int X2;
    public int Y2;
    public string Label = "";
    public string ColorHex = "#00E5FF";
}

internal static class EmergencyStopMonitor
{
    private const int VkEscape = 0x1B;
    private static readonly object StopLock = new object();
    private static bool _started;
    private static bool _triggered;
    private static DateTime _triggeredAtUtc = DateTime.MinValue;
    private static DateTime _lastEscDownUtc = DateTime.MinValue;
    private static bool _wasEscDown;

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    public static void Start()
    {
        lock (StopLock)
        {
            if (_started) return;
            _started = true;
        }
        var th = new Thread(PollLoop)
        {
            IsBackground = true,
            Name = "SkydiveEmergencyStop"
        };
        th.Start();
    }

    private static void PollLoop()
    {
        while (true)
        {
            try
            {
                bool isDown = (GetAsyncKeyState(VkEscape) & 0x8000) != 0;
                if (isDown && !_wasEscDown)
                {
                    var now = DateTime.UtcNow;
                    if (_lastEscDownUtc != DateTime.MinValue && (now - _lastEscDownUtc).TotalMilliseconds <= 600)
                    {
                        lock (StopLock)
                        {
                            _triggered = true;
                            _triggeredAtUtc = now;
                        }
                        _lastEscDownUtc = DateTime.MinValue;
                        try { SkydiveOverlay.Clear(); } catch { }
                    }
                    else
                    {
                        _lastEscDownUtc = now;
                    }
                }
                _wasEscDown = isDown;
            }
            catch { }
            Thread.Sleep(25);
        }
    }

    public static bool IsTriggered
    {
        get { lock (StopLock) return _triggered; }
    }

    public static void TriggerManual()
    {
        lock (StopLock)
        {
            _triggered = true;
            _triggeredAtUtc = DateTime.UtcNow;
        }
        try { SkydiveOverlay.Clear(); } catch { }
    }

    public static void Reset()
    {
        lock (StopLock)
        {
            _triggered = false;
            _triggeredAtUtc = DateTime.MinValue;
        }
    }

    public static void ThrowIfStopped()
    {
        lock (StopLock)
        {
            if (_triggered)
            {
                throw new Exception($"[emergency_stopped] Desktop automation paused by Double-Esc at {_triggeredAtUtc:O}. Call desktop_annotate(action='reset_stop') to resume.");
            }
        }
    }

    public static Dictionary<string, object> GetStatus()
    {
        lock (StopLock)
        {
            return new Dictionary<string, object>
            {
                ["ok"] = true,
                ["emergency_stopped"] = _triggered,
                ["triggered_at_utc"] = _triggered ? _triggeredAtUtc.ToString("O") : null
            };
        }
    }
}

internal static class SkydiveOverlay
{
    private static readonly object OverlayLock = new object();
    private static OverlayForm _form;
    private static Thread _uiThread;
    private static ManualResetEventSlim _readyEvent;

    private static void EnsureStarted()
    {
        lock (OverlayLock)
        {
            if (_form != null && !_form.IsDisposed) return;
            _readyEvent = new ManualResetEventSlim(false);
            _uiThread = new Thread(() =>
            {
                try
                {
                    Application.SetCompatibleTextRenderingDefault(false);
                }
                catch { }
                _form = new OverlayForm();
                _form.Shown += (_, _) => _readyEvent.Set();
                _form.Load += (_, _) => _readyEvent.Set();
                Application.Run(_form);
            });
            _uiThread.SetApartmentState(ApartmentState.STA);
            _uiThread.IsBackground = true;
            _uiThread.Name = "SkydiveOverlayThread";
            _uiThread.Start();
        }
        _readyEvent.Wait(1500);
    }

    public static Dictionary<string, object> Annotate(List<OverlayItem> items, int durationMs, bool clearExisting)
    {
        EnsureStarted();
        if (_form == null || _form.IsDisposed)
        {
            return new Dictionary<string, object> { ["ok"] = false, ["error"] = "Overlay window unavailable." };
        }
        _form.BeginInvoke(new Action(() => _form.ApplyAnnotations(items, durationMs, clearExisting)));
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "skydive-overlay",
            ["count"] = items?.Count ?? 0,
            ["duration_ms"] = durationMs
        };
    }

    public static Dictionary<string, object> Clear()
    {
        if (_form != null && !_form.IsDisposed && _form.IsHandleCreated)
        {
            try { _form.BeginInvoke(new Action(() => _form.ClearAnnotations())); } catch { }
        }
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "skydive-overlay",
            ["cleared"] = true
        };
    }

    private sealed class OverlayForm : Form
    {
        private const int WsExLayered = 0x80000;
        private const int WsExTransparent = 0x20;
        private const int WsExTopMost = 0x8;
        private const int WsExToolWindow = 0x80;
        private const int WsExNoActivate = 0x08000000;

        private readonly List<OverlayItem> _items = new List<OverlayItem>();
        private readonly System.Windows.Forms.Timer _clearTimer;

        public OverlayForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Bounds = SystemInformation.VirtualScreen;
            BackColor = Color.Magenta;
            TransparencyKey = Color.Magenta;
            DoubleBuffered = true;

            _clearTimer = new System.Windows.Forms.Timer();
            _clearTimer.Tick += (_, _) =>
            {
                _clearTimer.Stop();
                ClearAnnotations();
            };
        }

        protected override bool ShowWithoutActivation => true;

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WsExLayered | WsExTransparent | WsExTopMost | WsExToolWindow | WsExNoActivate;
                return cp;
            }
        }

        public void ApplyAnnotations(List<OverlayItem> items, int durationMs, bool clearExisting)
        {
            Bounds = SystemInformation.VirtualScreen;
            if (clearExisting) _items.Clear();
            if (items != null) _items.AddRange(items);
            _clearTimer.Stop();
            if (_items.Count > 0)
            {
                Visible = true;
                Invalidate();
                if (durationMs > 0)
                {
                    _clearTimer.Interval = Math.Clamp(durationMs, 200, 60000);
                    _clearTimer.Start();
                }
            }
            else
            {
                Visible = false;
            }
        }

        public void ClearAnnotations()
        {
            _clearTimer.Stop();
            _items.Clear();
            Visible = false;
            Invalidate();
        }

        private static Color ParseColor(string hex)
        {
            try
            {
                if (!string.IsNullOrWhiteSpace(hex))
                {
                    var c = ColorTranslator.FromHtml(hex.Trim());
                    if (c.ToArgb() != Color.Magenta.ToArgb()) return c;
                }
            }
            catch { }
            return Color.FromArgb(0, 229, 255);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            if (_items.Count == 0) return;

            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var origin = Bounds.Location;

            using var font = new Font("Segoe UI", 11f, FontStyle.Bold);
            foreach (var it in _items)
            {
                var col = ParseColor(it.ColorHex);
                int lx = it.X - origin.X;
                int ly = it.Y - origin.Y;
                using var pen = new Pen(col, 3.5f);

                string kind = (it.Kind ?? "box").ToLowerInvariant();
                if (kind == "circle")
                {
                    int w = Math.Max(16, it.W);
                    int h = Math.Max(16, it.H);
                    g.DrawEllipse(pen, lx, ly, w, h);
                }
                else if (kind == "arrow")
                {
                    pen.CustomEndCap = new AdjustableArrowCap(6f, 7f, true);
                    int lx2 = it.X2 - origin.X;
                    int ly2 = it.Y2 - origin.Y;
                    g.DrawLine(pen, lx, ly, lx2, ly2);
                }
                else if (kind == "box")
                {
                    int w = Math.Max(12, it.W);
                    int h = Math.Max(12, it.H);
                    g.DrawRectangle(pen, lx, ly, w, h);
                }

                if (!string.IsNullOrWhiteSpace(it.Label))
                {
                    var sz = g.MeasureString(it.Label, font);
                    float tx = lx;
                    float ty = kind == "label" ? ly : Math.Max(4, ly - sz.Height - 6);
                    using var bg = new SolidBrush(Color.FromArgb(20, 24, 34));
                    using var fg = new SolidBrush(col);
                    using var borderPen = new Pen(col, 1.5f);
                    g.FillRectangle(bg, tx - 4, ty - 2, sz.Width + 8, sz.Height + 4);
                    g.DrawRectangle(borderPen, tx - 4, ty - 2, sz.Width + 8, sz.Height + 4);
                    g.DrawString(it.Label, font, fg, tx, ty);
                }
            }
        }
    }
}
