using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;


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
