param(
  [Parameter(Mandatory=$true)]
  [ValidateSet("list-windows", "capture", "bring-to-front", "click", "drag", "type-text", "hotkey", "scroll", "clipboard-read", "clipboard-write", "ocr", "template-match", "wake-lock", "prepare-image", "worker")]
  [string]$Action,
  [string]$App = "",
  [int]$TargetPid = 0,
  [long]$WindowId = 0,
  [int]$OnScreenOnly = 1,
  [string]$OutPath = "",
  [int]$MaxDimension = 0,
  [ValidateSet("png", "jpeg", "jpg")]
  [string]$Format = "png",
  [int]$Quality = 78,
  [int]$CropX = 0,
  [int]$CropY = 0,
  [int]$CropW = 0,
  [int]$CropH = 0,
  [string]$Crop = "",
  [int]$NoCache = 0,
  [string]$DiffHash = "",
  [double]$X = 0,
  [double]$Y = 0,
  [double]$ToX = 0,
  [double]$ToY = 0,
  [int]$DurationMs = 500,
  [int]$Steps = 20,
  [int]$HasPoint = 0,
  [ValidateSet("left", "right", "middle")]
  [string]$Button = "left",
  [int]$Count = 1,
  [string]$TextB64 = "",
  [string]$Keys = "",
  [string]$KeysB64 = "",
  [ValidateSet("up", "down", "left", "right")]
  [string]$Direction = "down",
  [int]$Amount = 3,
  [ValidateSet("line", "page")]
  [string]$By = "line",
  [int]$IncludeText = 1,
  [string]$ImagePath = "",
  [string]$FilePath = "",
  [AllowEmptyString()][string]$Query = "",
  [string]$TemplatePath = "",
  [double]$Threshold = 0.80,
  [string]$Scales = "1.0",
  [int]$Enable = 1
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$cs = @"
using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

public static class HubWin32Desktop
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SetThreadExecutionState(uint esFlags);

    [DllImport("user32.dll")]
    private static extern bool IsClipboardFormatAvailable(uint format);

    private const uint CF_TEXT = 1;
    private const uint CF_BITMAP = 2;
    private const uint CF_DIB = 8;
    private const uint CF_UNICODETEXT = 13;
    private const uint CF_HDROP = 15;

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION u;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;

    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_HWHEEL = 0x01000;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

    private const uint ES_CONTINUOUS = 0x80000000;
    private const uint ES_SYSTEM_REQUIRED = 0x00000001;

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

    private const int DWMWA_CLOAKED = 14;
    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    private const int SW_RESTORE = 9;
    private const uint PW_RENDERFULLCONTENT = 2;

    private static ImageCodecInfo _jpegCodec;

    private static ImageCodecInfo GetJpegCodec()
    {
        if (_jpegCodec != null) return _jpegCodec;
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
        {
            if (c.FormatID == ImageFormat.Jpeg.Guid)
            {
                _jpegCodec = c;
                return c;
            }
        }
        return null;
    }

    public static void EnableDpiAwareness()
    {
        try
        {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    public static uint SetWakeLock(bool enable)
    {
        uint flags = enable ? (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) : ES_CONTINUOUS;
        return SetThreadExecutionState(flags);
    }

    private static void SendMouseEvent(int dx, int dy, uint mouseData, uint flags)
    {
        INPUT[] inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].u.mi = new MOUSEINPUT
        {
            dx = dx,
            dy = dy,
            mouseData = mouseData,
            dwFlags = flags,
            time = 0,
            dwExtraInfo = UIntPtr.Zero
        };
        uint sent = SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
        if (sent == 0)
        {
            throw new Exception("SendInput blocked by Windows UIPI or desktop lock (target window may be running elevated/Administrator).");
        }
    }

    private static void MoveCursorAbsolute(int screenX, int screenY)
    {
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        int absX = (int)Math.Round(((double)(screenX - vx) * 65535.0) / Math.Max(1, vw - 1));
        int absY = (int)Math.Round(((double)(screenY - vy) * 65535.0) / Math.Max(1, vh - 1));
        if (absX < 0) absX = 0; else if (absX > 65535) absX = 65535;
        if (absY < 0) absY = 0; else if (absY > 65535) absY = 65535;
        SendMouseEvent(absX, absY, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
    }

    private static bool IsCloaked(IntPtr hWnd)
    {
        try
        {
            int cloaked = 0;
            int hr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int)));
            return hr == 0 && cloaked != 0;
        }
        catch
        {
            return false;
        }
    }

    public sealed class WindowInfo
    {
        public int pid;
        public long window_id;
        public string app_name;
        public string title;
        public int x;
        public int y;
        public int width;
        public int height;
        public bool visible;
        public bool minimized;
    }

    public static List<WindowInfo> ListWindows(string appFilter, int pidFilter, bool onScreenOnly)
    {
        EnableDpiAwareness();
        var list = new List<WindowInfo>();
        var procNames = new Dictionary<int, string>();

        EnumWindows((hWnd, lParam) =>
        {
            bool visible = IsWindowVisible(hWnd);
            if (onScreenOnly && !visible) return true;
            if (onScreenOnly && IsCloaked(hWnd)) return true;

            int len = GetWindowTextLength(hWnd);
            if (onScreenOnly && len <= 0) return true;

            uint rawPid = 0;
            GetWindowThreadProcessId(hWnd, out rawPid);
            int p = unchecked((int)rawPid);
            if (pidFilter > 0 && p != pidFilter) return true;

            string title = "";
            if (len > 0)
            {
                var sb = new StringBuilder(len + 2);
                GetWindowText(hWnd, sb, sb.Capacity);
                title = sb.ToString().Trim();
            }
            if (onScreenOnly && string.IsNullOrEmpty(title)) return true;

            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            bool minimized = IsIconic(hWnd);
            if (onScreenOnly && !minimized && (w <= 0 || h <= 0)) return true;

            string appName;
            if (!procNames.TryGetValue(p, out appName))
            {
                try
                {
                    using (var proc = Process.GetProcessById(p))
                    {
                        appName = proc.ProcessName ?? "";
                    }
                }
                catch
                {
                    appName = "";
                }
                procNames[p] = appName;
            }

            if (!string.IsNullOrEmpty(appFilter))
            {
                bool matchApp = appName.IndexOf(appFilter, StringComparison.OrdinalIgnoreCase) >= 0;
                bool matchTitle = title.IndexOf(appFilter, StringComparison.OrdinalIgnoreCase) >= 0;
                if (!matchApp && !matchTitle) return true;
            }

            list.Add(new WindowInfo
            {
                pid = p,
                window_id = hWnd.ToInt64(),
                app_name = appName,
                title = title,
                x = rect.Left,
                y = rect.Top,
                width = w,
                height = h,
                visible = visible,
                minimized = minimized
            });
            return true;
        }, IntPtr.Zero);

        return list;
    }

    public static IntPtr ResolveHwnd(int pid, long windowId)
    {
        if (windowId > 0)
        {
            var h = new IntPtr(windowId);
            if (IsWindow(h)) return h;
        }
        if (pid > 0)
        {
            try
            {
                using (var proc = Process.GetProcessById(pid))
                {
                    if (proc.MainWindowHandle != IntPtr.Zero) return proc.MainWindowHandle;
                }
            }
            catch { }
            var wins = ListWindows("", pid, true);
            if (wins.Count > 0) return new IntPtr(wins[0].window_id);
        }
        return IntPtr.Zero;
    }

    private static bool LooksMostlyEmpty(Bitmap bmp)
    {
        int stepX = Math.Max(1, bmp.Width / 8);
        int stepY = Math.Max(1, bmp.Height / 8);
        int nonZero = 0;
        for (int y = stepY / 2; y < bmp.Height; y += stepY)
        {
            for (int x = stepX / 2; x < bmp.Width; x += stepX)
            {
                Color c = bmp.GetPixel(x, y);
                if (c.R != 0 || c.G != 0 || c.B != 0)
                {
                    nonZero++;
                    if (nonZero >= 3) return false;
                }
            }
        }
        return true;
    }

    public static Bitmap CaptureRawBitmap(int pid, long windowId, out int originX, out int originY)
    {
        EnableDpiAwareness();
        originX = 0;
        originY = 0;
        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero)
            {
                throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(120);
            }
            RECT rect;
            if (!GetWindowRect(hWnd, out rect))
            {
                throw new Exception("GetWindowRect failed for window_id=" + hWnd.ToInt64());
            }
            int w = Math.Max(1, rect.Right - rect.Left);
            int h = Math.Max(1, rect.Bottom - rect.Top);
            Bitmap raw = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            try
            {
                bool pwOk = false;
                using (Graphics g = Graphics.FromImage(raw))
                {
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        pwOk = PrintWindow(hWnd, hdc, PW_RENDERFULLCONTENT);
                        if (!pwOk) pwOk = PrintWindow(hWnd, hdc, 0);
                    }
                    finally
                    {
                        g.ReleaseHdc(hdc);
                    }
                }
                if (!pwOk || LooksMostlyEmpty(raw))
                {
                    using (Graphics g = Graphics.FromImage(raw))
                    {
                        g.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                    }
                }
                return raw;
            }
            catch (System.ComponentModel.Win32Exception ex)
            {
                raw.Dispose();
                throw new Exception("Window screen capture failed (interactive Windows desktop session may be locked or RDP-disconnected): " + ex.Message, ex);
            }
            catch
            {
                raw.Dispose();
                throw;
            }
        }
        else
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            originX = vs.Left;
            originY = vs.Top;
            int w = Math.Max(1, vs.Width > 0 ? vs.Width : GetSystemMetrics(SM_CXSCREEN));
            int h = Math.Max(1, vs.Height > 0 ? vs.Height : GetSystemMetrics(SM_CYSCREEN));
            Bitmap raw = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            try
            {
                using (Graphics g = Graphics.FromImage(raw))
                {
                    g.CopyFromScreen(originX, originY, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                }
                return raw;
            }
            catch (System.ComponentModel.Win32Exception ex)
            {
                raw.Dispose();
                throw new Exception("Desktop screen capture failed (interactive Windows desktop session may be locked or RDP-disconnected): " + ex.Message, ex);
            }
            catch
            {
                raw.Dispose();
                throw;
            }
        }
    }

    // 8x8 grid luminance hash (quantized 4-bit per cell -> 64 hex chars): detects frame diffs cleanly in <1ms
    public static string ComputeGridHash8x8(Bitmap bmp)
    {
        using (Bitmap tiny = new Bitmap(8, 8, PixelFormat.Format24bppRgb))
        {
            using (Graphics g = Graphics.FromImage(tiny))
            {
                g.InterpolationMode = InterpolationMode.Bilinear;
                g.DrawImage(bmp, 0, 0, 8, 8);
            }
            var rect = new Rectangle(0, 0, 8, 8);
            BitmapData data = tiny.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
            try
            {
                int stride = data.Stride;
                byte[] buf = new byte[stride * 8];
                Marshal.Copy(data.Scan0, buf, 0, buf.Length);
                char[] hex = new char[64];
                const string digits = "0123456789abcdef";
                int idx = 0;
                for (int y = 0; y < 8; y++)
                {
                    int rowOff = y * stride;
                    for (int x = 0; x < 8; x++)
                    {
                        int p = rowOff + x * 3;
                        int lum = (buf[p + 2] * 77 + buf[p + 1] * 150 + buf[p] * 29) >> 8;
                        hex[idx++] = digits[(lum >> 4) & 0x0f];
                    }
                }
                return new string(hex);
            }
            finally
            {
                tiny.UnlockBits(data);
            }
        }
    }

    private static void SaveEncodedBitmap(Bitmap bmp, string outPath, string format, int quality)
    {
        bool isJpeg = string.Equals(format, "jpeg", StringComparison.OrdinalIgnoreCase) ||
                      string.Equals(format, "jpg", StringComparison.OrdinalIgnoreCase);
        if (isJpeg)
        {
            ImageCodecInfo codec = GetJpegCodec();
            if (codec != null)
            {
                int q = Math.Max(20, Math.Min(98, quality > 0 ? quality : 78));
                using (var encParams = new EncoderParameters(1))
                {
                    encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)q);
                    bmp.Save(outPath, codec, encParams);
                    return;
                }
            }
            bmp.Save(outPath, ImageFormat.Jpeg);
            return;
        }
        bmp.Save(outPath, ImageFormat.Png);
    }

    public sealed class CaptureResult
    {
        public bool unchanged;
        public string hash;
        public string format;
        public int width;
        public int height;
        public int originalWidth;
        public int originalHeight;
        public int originX;
        public int originY;
        public long bytes;
    }

    public static CaptureResult CaptureSmart(
        int pid,
        long windowId,
        string outPath,
        int maxDim,
        string format,
        int quality,
        int cropX,
        int cropY,
        int cropW,
        int cropH,
        string diffHash)
    {
        int originX, originY;
        Bitmap raw = CaptureRawBitmap(pid, windowId, out originX, out originY);
        Bitmap cropped = null;
        Bitmap finalBmp = null;
        try
        {
            Bitmap src = raw;
            if (cropW > 0 && cropH > 0)
            {
                int rx = Math.Max(0, Math.Min(raw.Width - 1, cropX));
                int ry = Math.Max(0, Math.Min(raw.Height - 1, cropY));
                int rw = Math.Max(1, Math.Min(cropW, raw.Width - rx));
                int rh = Math.Max(1, Math.Min(cropH, raw.Height - ry));
                cropped = raw.Clone(new Rectangle(rx, ry, rw, rh), PixelFormat.Format24bppRgb);
                src = cropped;
                originX += rx;
                originY += ry;
            }

            int origW = src.Width;
            int origH = src.Height;
            int outW = origW;
            int outH = origH;
            if (maxDim > 0 && (origW > maxDim || origH > maxDim))
            {
                double scale = Math.Min((double)maxDim / origW, (double)maxDim / origH);
                outW = Math.Max(1, (int)Math.Round(origW * scale));
                outH = Math.Max(1, (int)Math.Round(origH * scale));
            }

            string currentHash = ComputeGridHash8x8(src);
            string normFmt = (string.Equals(format, "jpeg", StringComparison.OrdinalIgnoreCase) || string.Equals(format, "jpg", StringComparison.OrdinalIgnoreCase))
                ? "jpeg"
                : "png";

            if (!string.IsNullOrEmpty(diffHash) && string.Equals(currentHash, diffHash, StringComparison.OrdinalIgnoreCase))
            {
                return new CaptureResult
                {
                    unchanged = true,
                    hash = currentHash,
                    format = normFmt,
                    width = outW,
                    height = outH,
                    originalWidth = origW,
                    originalHeight = origH,
                    originX = originX,
                    originY = originY,
                    bytes = 0
                };
            }

            if (outW != origW || outH != origH)
            {
                finalBmp = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
                using (Graphics g = Graphics.FromImage(finalBmp))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(src, 0, 0, outW, outH);
                }
                SaveEncodedBitmap(finalBmp, outPath, normFmt, quality);
            }
            else
            {
                SaveEncodedBitmap(src, outPath, normFmt, quality);
            }

            long fileBytes = 0;
            try { fileBytes = new FileInfo(outPath).Length; } catch { }

            return new CaptureResult
            {
                unchanged = false,
                hash = currentHash,
                format = normFmt,
                width = outW,
                height = outH,
                originalWidth = origW,
                originalHeight = origH,
                originX = originX,
                originY = originY,
                bytes = fileBytes
            };
        }
        finally
        {
            if (finalBmp != null) finalBmp.Dispose();
            if (cropped != null) cropped.Dispose();
            if (raw != null) raw.Dispose();
        }
    }

    public sealed class OcrCapturePrep
    {
        public Bitmap bitmap;
        public string hash;
        public int fullWidth;
        public int fullHeight;
        public int cropX;
        public int cropY;
        public int cropW;
        public int cropH;
        public bool cropped;
        public int originX;
        public int originY;
    }

    public static OcrCapturePrep PrepareOcrBitmap(
        int pid,
        long windowId,
        string imagePath,
        bool hasCrop,
        double cropX,
        double cropY,
        double cropW,
        double cropH)
    {
        int originX = 0, originY = 0;
        Bitmap raw = null;
        Bitmap target = null;
        try
        {
            if (!string.IsNullOrEmpty(imagePath))
            {
                raw = new Bitmap(imagePath);
            }
            else
            {
                raw = CaptureRawBitmap(pid, windowId, out originX, out originY);
            }
            int fullW = raw.Width;
            int fullH = raw.Height;
            int rx = 0, ry = 0, rw = fullW, rh = fullH;
            bool didCrop = false;
            target = raw;

            if (hasCrop &&
                !double.IsNaN(cropX) && !double.IsInfinity(cropX) &&
                !double.IsNaN(cropY) && !double.IsInfinity(cropY) &&
                !double.IsNaN(cropW) && !double.IsInfinity(cropW) &&
                !double.IsNaN(cropH) && !double.IsInfinity(cropH) &&
                cropX >= 0 && cropY >= 0 && cropW > 0 && cropH > 0)
            {
                bool isNorm = (cropX <= 1.0 && cropY <= 1.0 && cropW <= 1.0 && cropH <= 1.0);
                rx = isNorm ? (int)Math.Round(cropX * fullW) : (int)Math.Round(cropX);
                ry = isNorm ? (int)Math.Round(cropY * fullH) : (int)Math.Round(cropY);
                rw = isNorm ? (int)Math.Round(cropW * fullW) : (int)Math.Round(cropW);
                rh = isNorm ? (int)Math.Round(cropH * fullH) : (int)Math.Round(cropH);
                rx = Math.Max(0, Math.Min(fullW - 1, rx));
                ry = Math.Max(0, Math.Min(fullH - 1, ry));
                rw = Math.Max(1, Math.Min(rw, fullW - rx));
                rh = Math.Max(1, Math.Min(rh, fullH - ry));

                Bitmap croppedBmp = new Bitmap(rw, rh, PixelFormat.Format24bppRgb);
                try
                {
                    using (Graphics g = Graphics.FromImage(croppedBmp))
                    {
                        g.DrawImage(raw, new Rectangle(0, 0, rw, rh), new Rectangle(rx, ry, rw, rh), GraphicsUnit.Pixel);
                    }
                }
                catch
                {
                    croppedBmp.Dispose();
                    throw;
                }
                raw.Dispose();
                raw = null;
                target = croppedBmp;
                didCrop = true;
            }

            string hash = ComputeGridHash8x8(target);
            var prep = new OcrCapturePrep
            {
                bitmap = target,
                hash = hash,
                fullWidth = fullW,
                fullHeight = fullH,
                cropX = rx,
                cropY = ry,
                cropW = rw,
                cropH = rh,
                cropped = didCrop,
                originX = originX,
                originY = originY
            };
            target = null;
            raw = null;
            return prep;
        }
        finally
        {
            if (target != null) target.Dispose();
            if (raw != null && !ReferenceEquals(raw, target)) raw.Dispose();
        }
    }

    public static byte[] EncodeBitmapToPngBytes(Bitmap bmp)
    {
        using (var ms = new MemoryStream())
        {
            bmp.Save(ms, ImageFormat.Png);
            return ms.ToArray();
        }
    }

    public static byte[] CaptureToMemoryPngBytes(int pid, long windowId, out int width, out int height, out int originX, out int originY)
    {
        using (Bitmap bmp = CaptureRawBitmap(pid, windowId, out originX, out originY))
        {
            width = bmp.Width;
            height = bmp.Height;
            using (var ms = new MemoryStream())
            {
                bmp.Save(ms, ImageFormat.Png);
                return ms.ToArray();
            }
        }
    }

    public static int[] PrepareImageForVision(string inputPath, string outPath, int maxDim, int quality, int cropX, int cropY, int cropW, int cropH)
    {
        Bitmap raw = null;
        Bitmap cropped = null;
        Bitmap dst = null;
        try
        {
            raw = new Bitmap(inputPath);
            int fullW = raw.Width;
            int fullH = raw.Height;
            int rx = 0, ry = 0;
            Bitmap src = raw;
            if (cropW > 0 && cropH > 0)
            {
                rx = Math.Max(0, Math.Min(fullW - 1, cropX));
                ry = Math.Max(0, Math.Min(fullH - 1, cropY));
                int rw = Math.Max(1, Math.Min(cropW, fullW - rx));
                int rh = Math.Max(1, Math.Min(cropH, fullH - ry));
                cropped = raw.Clone(new Rectangle(rx, ry, rw, rh), PixelFormat.Format24bppRgb);
                src = cropped;
            }
            int origW = src.Width;
            int origH = src.Height;
            int outW = origW;
            int outH = origH;
            int safeMax = maxDim > 0 ? Math.Max(256, maxDim) : 1280;
            if (origW > safeMax || origH > safeMax)
            {
                double scale = Math.Min((double)safeMax / origW, (double)safeMax / origH);
                outW = Math.Max(1, (int)Math.Round(origW * scale));
                outH = Math.Max(1, (int)Math.Round(origH * scale));
            }
            dst = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(dst))
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.DrawImage(src, 0, 0, outW, outH);
            }
            SaveEncodedBitmap(dst, outPath, "jpeg", quality > 0 ? quality : 84);
            return new int[] { origW, origH, outW, outH, rx, ry, fullW, fullH };
        }
        finally
        {
            if (dst != null) dst.Dispose();
            if (cropped != null) cropped.Dispose();
            if (raw != null) raw.Dispose();
        }
    }

    public static long BringToFront(int pid, long windowId)
    {
        IntPtr hWnd = ResolveHwnd(pid, windowId);
        if (hWnd == IntPtr.Zero)
        {
            throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
        }
        if (IsIconic(hWnd))
        {
            ShowWindow(hWnd, SW_RESTORE);
        }
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
        return hWnd.ToInt64();
    }

    public static int[] Click(int pid, long windowId, double x, double y, string button, int count)
    {
        EnableDpiAwareness();
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);

        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero)
            {
                throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(120);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(40);
            RECT rect;
            if (!GetWindowRect(hWnd, out rect))
            {
                throw new Exception("GetWindowRect failed for window_id=" + hWnd.ToInt64());
            }
            screenX = rect.Left + (int)Math.Round(x);
            screenY = rect.Top + (int)Math.Round(y);
        }

        uint downFlag = MOUSEEVENTF_LEFTDOWN;
        uint upFlag = MOUSEEVENTF_LEFTUP;
        if (string.Equals(button, "right", StringComparison.OrdinalIgnoreCase))
        {
            downFlag = MOUSEEVENTF_RIGHTDOWN;
            upFlag = MOUSEEVENTF_RIGHTUP;
        }
        else if (string.Equals(button, "middle", StringComparison.OrdinalIgnoreCase))
        {
            downFlag = MOUSEEVENTF_MIDDLEDOWN;
            upFlag = MOUSEEVENTF_MIDDLEUP;
        }

        MoveCursorAbsolute(screenX, screenY);
        Thread.Sleep(25);
        int clicks = Math.Max(1, Math.Min(3, count));
        for (int i = 0; i < clicks; i++)
        {
            SendMouseEvent(0, 0, 0, downFlag);
            Thread.Sleep(20);
            SendMouseEvent(0, 0, 0, upFlag);
            if (i + 1 < clicks) Thread.Sleep(45);
        }

        return new int[] { screenX, screenY };
    }

    public static int[] Drag(int pid, long windowId, double fromX, double fromY, double toX, double toY, string button, int durationMs, int steps)
    {
        EnableDpiAwareness();
        int sx0 = (int)Math.Round(fromX);
        int sy0 = (int)Math.Round(fromY);
        int sx1 = (int)Math.Round(toX);
        int sy1 = (int)Math.Round(toY);

        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero)
            {
                throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(120);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(40);
            RECT rect;
            if (!GetWindowRect(hWnd, out rect))
            {
                throw new Exception("GetWindowRect failed for window_id=" + hWnd.ToInt64());
            }
            sx0 = rect.Left + (int)Math.Round(fromX);
            sy0 = rect.Top + (int)Math.Round(fromY);
            sx1 = rect.Left + (int)Math.Round(toX);
            sy1 = rect.Top + (int)Math.Round(toY);
        }

        uint downFlag = MOUSEEVENTF_LEFTDOWN;
        uint upFlag = MOUSEEVENTF_LEFTUP;
        if (string.Equals(button, "right", StringComparison.OrdinalIgnoreCase))
        {
            downFlag = MOUSEEVENTF_RIGHTDOWN;
            upFlag = MOUSEEVENTF_RIGHTUP;
        }
        else if (string.Equals(button, "middle", StringComparison.OrdinalIgnoreCase))
        {
            downFlag = MOUSEEVENTF_MIDDLEDOWN;
            upFlag = MOUSEEVENTF_MIDDLEUP;
        }

        int nSteps = Math.Max(1, Math.Min(200, steps));
        int totalMs = Math.Max(0, Math.Min(10000, durationMs));
        int sleepPerStep = Math.Max(1, totalMs / nSteps);

        MoveCursorAbsolute(sx0, sy0);
        Thread.Sleep(25);
        SendMouseEvent(0, 0, 0, downFlag);
        try
        {
            Thread.Sleep(20);
            for (int i = 1; i <= nSteps; i++)
            {
                double t = (double)i / (double)nSteps;
                int cx = (int)Math.Round(sx0 + (sx1 - sx0) * t);
                int cy = (int)Math.Round(sy0 + (sy1 - sy0) * t);
                MoveCursorAbsolute(cx, cy);
                Thread.Sleep(sleepPerStep);
            }
        }
        finally
        {
            try { SendMouseEvent(0, 0, 0, upFlag); } catch { }
        }
        return new int[] { sx0, sy0, sx1, sy1 };
    }

    private static INPUT MakeKeyInput(ushort vk, ushort scan, uint flags)
    {
        INPUT inp = new INPUT();
        inp.type = INPUT_KEYBOARD;
        inp.u.ki = new KEYBDINPUT
        {
            wVk = vk,
            wScan = scan,
            dwFlags = flags,
            time = 0,
            dwExtraInfo = UIntPtr.Zero
        };
        return inp;
    }

    public static int TypeText(int pid, long windowId, bool hasPoint, double x, double y, string text)
    {
        if (hasPoint)
        {
            Click(pid, windowId, x, y, "left", 1);
            Thread.Sleep(40);
        }
        else if (pid > 0 || windowId > 0)
        {
            BringToFront(pid, windowId);
            Thread.Sleep(60);
        }

        string norm = (text ?? "").Replace("\r\n", "\n").Replace("\r", "\n");
        if (norm.Length == 0) return 0;

        List<INPUT> batch = new List<INPUT>(norm.Length * 2);
        foreach (char ch in norm)
        {
            if (ch == '\n')
            {
                batch.Add(MakeKeyInput(0x0D, 0, 0));
                batch.Add(MakeKeyInput(0x0D, 0, KEYEVENTF_KEYUP));
            }
            else if (ch == '\t')
            {
                batch.Add(MakeKeyInput(0x09, 0, 0));
                batch.Add(MakeKeyInput(0x09, 0, KEYEVENTF_KEYUP));
            }
            else
            {
                batch.Add(MakeKeyInput(0, (ushort)ch, KEYEVENTF_UNICODE));
                batch.Add(MakeKeyInput(0, (ushort)ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
            }
        }
        int cbSize = Marshal.SizeOf(typeof(INPUT));
        int offset = 0;
        const int chunk = 64;
        while (offset < batch.Count)
        {
            int take = Math.Min(chunk, batch.Count - offset);
            INPUT[] slice = batch.GetRange(offset, take).ToArray();
            uint sent = SendInput((uint)slice.Length, slice, cbSize);
            if (sent == 0 && slice.Length > 0)
            {
                throw new Exception("SendInput blocked by Windows UIPI or desktop lock (target window may be running elevated/Administrator).");
            }
            offset += take;
            if (offset < batch.Count) Thread.Sleep(10);
        }
        return norm.Length;
    }

    private static ushort MapVirtualKey(string raw, out bool isExtended)
    {
        isExtended = false;
        if (raw == " ") return 0x20;
        string k = (raw ?? "").Trim().ToLowerInvariant();
        if (k.Length == 1)
        {
            char c = k[0];
            if (c >= 'a' && c <= 'z') return (ushort)('A' + (c - 'a'));
            if (c >= '0' && c <= '9') return (ushort)c;
            switch (c)
            {
                case '-': return 0xBD;
                case '=': return 0xBB;
                case '[': return 0xDB;
                case ']': return 0xDD;
                case '\\': return 0xDC;
                case ';': return 0xBA;
                case '\'': return 0xDE;
                case ',': return 0xBC;
                case '.': return 0xBE;
                case '/': return 0xBF;
                case (char)96: return 0xC0;
            }
        }
        switch (k)
        {
            case "ctrl": case "control": case "lctrl": return 0x11;
            case "alt": case "menu": case "option": return 0x12;
            case "shift": case "lshift": return 0x10;
            case "win": case "meta": case "cmd": case "command": case "super": case "lwin": isExtended = true; return 0x5B;
            case "return": case "enter": return 0x0D;
            case "escape": case "esc": return 0x1B;
            case "tab": return 0x09;
            case "space": case "spacebar": return 0x20;
            case "backspace": case "back": return 0x08;
            case "delete": case "del": isExtended = true; return 0x2E;
            case "insert": case "ins": isExtended = true; return 0x2D;
            case "up": case "arrowup": isExtended = true; return 0x26;
            case "down": case "arrowdown": isExtended = true; return 0x28;
            case "left": case "arrowleft": isExtended = true; return 0x25;
            case "right": case "arrowright": isExtended = true; return 0x27;
            case "home": isExtended = true; return 0x24;
            case "end": isExtended = true; return 0x23;
            case "pageup": case "pgup": case "page_up": isExtended = true; return 0x21;
            case "pagedown": case "pgdn": case "page_down": isExtended = true; return 0x22;
            case "capslock": case "caps": return 0x14;
            case "printscreen": case "prtsc": return 0x2C;
        }
        if (k.StartsWith("f") && k.Length >= 2)
        {
            int fn;
            if (int.TryParse(k.Substring(1), out fn) && fn >= 1 && fn <= 24)
            {
                return (ushort)(0x6F + fn);
            }
        }
        throw new Exception("Unsupported key name for Win32 fallback: " + raw);
    }

    public static string[] SendHotkey(int pid, long windowId, string keysCsv)
    {
        string[] parts = (keysCsv ?? "").Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
        return SendHotkeyArray(pid, windowId, parts);
    }

    public static string[] SendHotkeyArray(int pid, long windowId, string[] parts)
    {
        if (pid > 0 || windowId > 0)
        {
            BringToFront(pid, windowId);
            Thread.Sleep(60);
        }
        if (parts == null || parts.Length == 0) throw new Exception("No keys provided for hotkey action");

        List<ushort> vks = new List<ushort>();
        List<bool> exts = new List<bool>();
        List<string> cleaned = new List<string>();
        foreach (string p in parts)
        {
            string t = (p == " ") ? "space" : (p ?? "").Trim();
            if (t.Length == 0) continue;
            bool ext;
            ushort vk = MapVirtualKey(t, out ext);
            vks.Add(vk);
            exts.Add(ext);
            cleaned.Add(t);
        }
        if (vks.Count == 0) throw new Exception("No keys provided for hotkey action");

        int cbSize = Marshal.SizeOf(typeof(INPUT));
        INPUT[] downs = new INPUT[vks.Count];
        for (int i = 0; i < vks.Count; i++)
        {
            downs[i] = MakeKeyInput(vks[i], 0, exts[i] ? KEYEVENTF_EXTENDEDKEY : 0);
        }
        INPUT[] ups = new INPUT[vks.Count];
        for (int i = 0; i < vks.Count; i++)
        {
            int rev = vks.Count - 1 - i;
            ups[i] = MakeKeyInput(vks[rev], 0, KEYEVENTF_KEYUP | (exts[rev] ? KEYEVENTF_EXTENDEDKEY : 0));
        }
        uint sentDown = 0;
        try
        {
            sentDown = SendInput((uint)downs.Length, downs, cbSize);
            if (sentDown == 0 && downs.Length > 0)
            {
                throw new Exception("SendInput blocked by Windows UIPI or desktop lock (target window may be running elevated/Administrator).");
            }
            Thread.Sleep(25);
        }
        finally
        {
            SendInput((uint)ups.Length, ups, cbSize);
        }
        return cleaned.ToArray();
    }

    public static int[] Scroll(int pid, long windowId, bool hasPoint, double x, double y, string direction, int amount, string by)
    {
        EnableDpiAwareness();
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);
        bool moveCursor = hasPoint;

        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero)
            {
                throw new Exception("Target window not found for pid=" + pid + ", window_id=" + windowId);
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(120);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(40);
            RECT rect;
            if (GetWindowRect(hWnd, out rect))
            {
                if (hasPoint)
                {
                    screenX = rect.Left + (int)Math.Round(x);
                    screenY = rect.Top + (int)Math.Round(y);
                }
                else
                {
                    screenX = rect.Left + Math.Max(1, (rect.Right - rect.Left) / 2);
                    screenY = rect.Top + Math.Max(1, (rect.Bottom - rect.Top) / 2);
                    moveCursor = true;
                }
            }
        }

        if (moveCursor)
        {
            MoveCursorAbsolute(screenX, screenY);
            Thread.Sleep(25);
        }

        string dir = (direction ?? "down").Trim().ToLowerInvariant();
        int mult = string.Equals(by, "page", StringComparison.OrdinalIgnoreCase) ? 5 : 1;
        int steps = Math.Max(1, Math.Min(250, amount * mult));
        uint flag = (dir == "left" || dir == "right") ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
        int delta = (dir == "up" || dir == "right") ? 120 : -120;

        for (int i = 0; i < steps; i++)
        {
            SendMouseEvent(0, 0, unchecked((uint)delta), flag);
            if (i + 1 < steps) Thread.Sleep(12);
        }

        return new int[] { screenX, screenY, steps };
    }

    private static T RunSta<T>(Func<T> fn)
    {
        if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA)
        {
            return fn();
        }
        T result = default(T);
        Exception captured = null;
        Thread t = new Thread(() =>
        {
            try { result = fn(); }
            catch (Exception ex) { captured = ex; }
        });
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        t.Join();
        if (captured != null) throw captured;
        return result;
    }

    private static T WithClipboardRetry<T>(Func<T> fn)
    {
        int[] delays = new int[] { 30, 60, 120, 200, 300 };
        Exception last = null;
        for (int attempt = 0; attempt < delays.Length; attempt++)
        {
            try
            {
                return fn();
            }
            catch (ExternalException ex)
            {
                last = ex;
                Thread.Sleep(delays[attempt]);
            }
        }
        return fn();
    }

    public static Dictionary<string, object> ClipboardRead(bool includeText)
    {
        bool hasText = IsClipboardFormatAvailable(CF_UNICODETEXT) || IsClipboardFormatAvailable(CF_TEXT);
        bool hasImage = IsClipboardFormatAvailable(CF_BITMAP) || IsClipboardFormatAvailable(CF_DIB);
        bool hasFiles = IsClipboardFormatAvailable(CF_HDROP);
        var res = new Dictionary<string, object>();
        res["has_text"] = hasText;
        res["has_image"] = hasImage;
        res["has_files"] = hasFiles;
        if ((!includeText || !hasText) && !hasFiles)
        {
            return res;
        }
        return RunSta(() => WithClipboardRetry(() =>
        {
            if (includeText && hasText)
            {
                res["text"] = Clipboard.GetText(TextDataFormat.UnicodeText);
            }
            if (hasFiles)
            {
                StringCollection sc = Clipboard.GetFileDropList();
                List<string> files = new List<string>();
                if (sc != null)
                {
                    foreach (string s in sc) files.Add(s);
                }
                res["files"] = files;
            }
            return res;
        }));
    }

    public static string ClipboardWrite(string text, string imagePath, string filePath)
    {
        return RunSta(() => WithClipboardRetry(() =>
        {
            if (!string.IsNullOrEmpty(imagePath))
            {
                string full = Path.GetFullPath(imagePath);
                if (!File.Exists(full)) throw new FileNotFoundException("image_path not found", full);
                using (Image src = Image.FromFile(full))
                using (Bitmap copy = new Bitmap(src))
                {
                    Clipboard.SetImage(copy);
                }
                return "image";
            }
            if (!string.IsNullOrEmpty(filePath))
            {
                string full = Path.GetFullPath(filePath);
                if (!File.Exists(full) && !Directory.Exists(full)) throw new FileNotFoundException("file_path not found", full);
                StringCollection sc = new StringCollection();
                sc.Add(full);
                Clipboard.SetFileDropList(sc);
                return "file";
            }
            if (string.IsNullOrEmpty(text))
            {
                Clipboard.Clear();
                return "cleared";
            }
            Clipboard.SetText(text, TextDataFormat.UnicodeText);
            return "text";
        }));
    }

    // ---- Built-in Parallel Coarse-to-Fine NCC Template Matcher (compiled once in worker!) ----
    private static byte[] ToGray(Bitmap bmp, out int w, out int h)
    {
        w = bmp.Width;
        h = bmp.Height;
        var rect = new Rectangle(0, 0, w, h);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        int stride = data.Stride;
        byte[] raw = new byte[stride * h];
        Marshal.Copy(data.Scan0, raw, 0, raw.Length);
        bmp.UnlockBits(data);
        byte[] gray = new byte[w * h];
        for (int y = 0; y < h; y++)
        {
            int rowOff = y * stride;
            int gOff = y * w;
            for (int x = 0; x < w; x++)
            {
                int p = rowOff + x * 3;
                gray[gOff + x] = (byte)((raw[p + 2] * 77 + raw[p + 1] * 150 + raw[p] * 29) >> 8);
            }
        }
        return gray;
    }

    private static double EvalNcc(byte[] s, int sw, byte[] t, int tw, int th, int ox, int oy, int step, double tMean, double tNorm)
    {
        double sSum = 0, sSq = 0, dot = 0;
        int n = 0;
        for (int y = 0; y < th; y += step)
        {
            int sRow = (oy + y) * sw + ox;
            int tRow = y * tw;
            for (int x = 0; x < tw; x += step)
            {
                double sv = s[sRow + x];
                double tv = t[tRow + x];
                sSum += sv;
                sSq += sv * sv;
                dot += sv * (tv - tMean);
                n++;
            }
        }
        double sVar = sSq - (sSum * sSum) / n;
        if (sVar < 1e-6) return 0.0;
        double denom = Math.Sqrt(sVar) * tNorm;
        return denom > 1e-6 ? dot / denom : 0.0;
    }

    private static void ComputeTemplateStats(byte[] t, int tw, int th, int step, out double mean, out double norm)
    {
        double sum = 0;
        int n = 0;
        for (int y = 0; y < th; y += step)
        {
            int row = y * tw;
            for (int x = 0; x < tw; x += step) { sum += t[row + x]; n++; }
        }
        mean = sum / Math.Max(1, n);
        double sq = 0;
        for (int y = 0; y < th; y += step)
        {
            int row = y * tw;
            for (int x = 0; x < tw; x += step)
            {
                double d = t[row + x] - mean;
                sq += d * d;
            }
        }
        norm = Math.Sqrt(sq);
    }

    private static void InsertCandidate(double[] topS, int[] topX, int[] topY, int maxC, int nmsDistX, int nmsDistY, double scVal, int x, int y)
    {
        int nearIdx = -1;
        for (int k = 0; k < maxC; k++)
        {
            if (topS[k] < -1.5) break;
            if (Math.Abs(x - topX[k]) < nmsDistX && Math.Abs(y - topY[k]) < nmsDistY)
            {
                nearIdx = k;
                break;
            }
        }
        if (nearIdx >= 0)
        {
            if (scVal > topS[nearIdx])
            {
                topS[nearIdx] = scVal;
                topX[nearIdx] = x;
                topY[nearIdx] = y;
                int pos = nearIdx;
                while (pos > 0 && topS[pos] > topS[pos - 1])
                {
                    double tmpS = topS[pos - 1]; topS[pos - 1] = topS[pos]; topS[pos] = tmpS;
                    int tmpX = topX[pos - 1]; topX[pos - 1] = topX[pos]; topX[pos] = tmpX;
                    int tmpY = topY[pos - 1]; topY[pos - 1] = topY[pos]; topY[pos] = tmpY;
                    pos--;
                }
            }
        }
        else if (scVal > topS[maxC - 1])
        {
            int pos = maxC - 1;
            while (pos > 0 && scVal > topS[pos - 1])
            {
                topS[pos] = topS[pos - 1];
                topX[pos] = topX[pos - 1];
                topY[pos] = topY[pos - 1];
                pos--;
            }
            topS[pos] = scVal;
            topX[pos] = x;
            topY[pos] = y;
        }
    }

    public sealed class TemplateMatchResult
    {
        public bool found;
        public double score;
        public double threshold;
        public int x;
        public int y;
        public int width;
        public int height;
        public int cx;
        public int cy;
        public double scale;
        public int screenWidth;
        public int screenHeight;
        public int originX;
        public int originY;
    }

    public static TemplateMatchResult MatchTemplate(int pid, long windowId, string screenPath, string templatePath, double threshold, double[] scales)
    {
        int originX = 0, originY = 0;
        Bitmap sBmp = null;
        try
        {
            if (!string.IsNullOrEmpty(screenPath))
            {
                sBmp = new Bitmap(screenPath);
            }
            else
            {
                sBmp = CaptureRawBitmap(pid, windowId, out originX, out originY);
            }
            using (var tOrig = new Bitmap(templatePath))
            {
                int sw, sh;
                byte[] sGray = ToGray(sBmp, out sw, out sh);

                double bestScore = -1.0;
                int bestX = 0, bestY = 0, bestW = 0, bestH = 0;
                double bestScale = 1.0;

                foreach (double sc in scales)
                {
                    int tw = Math.Max(4, (int)Math.Round(tOrig.Width * sc));
                    int th = Math.Max(4, (int)Math.Round(tOrig.Height * sc));
                    if (tw > sw || th > sh) continue;

                    Bitmap tBmp = (tw == tOrig.Width && th == tOrig.Height) ? tOrig : new Bitmap(tOrig, new Size(tw, th));
                    try
                    {
                        int dummyW, dummyH;
                        byte[] tGray = ToGray(tBmp, out dummyW, out dummyH);

                        int coarseStep = (tw >= 24 && th >= 24) ? 4 : 2;
                        int scanStride = coarseStep;
                        double cMean, cNorm;
                        ComputeTemplateStats(tGray, tw, th, coarseStep, out cMean, out cNorm);
                        if (cNorm < 1e-6) continue;

                        int maxC = 5;
                        int nmsDistX = Math.Max(scanStride * 2, tw / 2);
                        int nmsDistY = Math.Max(scanStride * 2, th / 2);
                        double[] topS = new double[maxC];
                        int[] topX = new int[maxC];
                        int[] topY = new int[maxC];
                        for (int i = 0; i < maxC; i++) topS[i] = -2.0;

                        int maxX = sw - tw;
                        int maxY = sh - th;
                        int rowCount = (maxY / scanStride) + 1;
                        object mergeLock = new object();

                        Parallel.For(0, rowCount,
                            () =>
                            {
                                double[] ls = new double[maxC];
                                for (int i = 0; i < maxC; i++) ls[i] = -2.0;
                                return new Tuple<double[], int[], int[]>(ls, new int[maxC], new int[maxC]);
                            },
                            (rowIdx, state, local) =>
                            {
                                int y = rowIdx * scanStride;
                                for (int x = 0; x <= maxX; x += scanStride)
                                {
                                    double scVal = EvalNcc(sGray, sw, tGray, tw, th, x, y, coarseStep, cMean, cNorm);
                                    if (scVal > local.Item1[maxC - 1])
                                    {
                                        InsertCandidate(local.Item1, local.Item2, local.Item3, maxC, nmsDistX, nmsDistY, scVal, x, y);
                                    }
                                }
                                return local;
                            },
                            (local) =>
                            {
                                lock (mergeLock)
                                {
                                    for (int i = 0; i < maxC; i++)
                                    {
                                        if (local.Item1[i] < -1.5) break;
                                        InsertCandidate(topS, topX, topY, maxC, nmsDistX, nmsDistY, local.Item1[i], local.Item2[i], local.Item3[i]);
                                    }
                                }
                            });

                        double fMean, fNorm;
                        ComputeTemplateStats(tGray, tw, th, 1, out fMean, out fNorm);
                        if (fNorm < 1e-6) continue;

                        for (int i = 0; i < maxC; i++)
                        {
                            if (topS[i] < -1.5) break;
                            int y0 = Math.Max(0, topY[i] - scanStride);
                            int y1 = Math.Min(maxY, topY[i] + scanStride);
                            int x0 = Math.Max(0, topX[i] - scanStride);
                            int x1 = Math.Min(maxX, topX[i] + scanStride);
                            for (int y = y0; y <= y1; y++)
                            {
                                for (int x = x0; x <= x1; x++)
                                {
                                    double scVal = EvalNcc(sGray, sw, tGray, tw, th, x, y, 1, fMean, fNorm);
                                    if (scVal > bestScore)
                                    {
                                        bestScore = scVal;
                                        bestX = x;
                                        bestY = y;
                                        bestW = tw;
                                        bestH = th;
                                        bestScale = sc;
                                    }
                                }
                            }
                        }
                    }
                    finally
                    {
                        if (!ReferenceEquals(tBmp, tOrig)) tBmp.Dispose();
                    }
                }

                bool found = bestScore >= threshold;
                return new TemplateMatchResult
                {
                    found = found,
                    score = Math.Round(bestScore, 4),
                    threshold = Math.Round(threshold, 4),
                    x = bestX,
                    y = bestY,
                    width = bestW,
                    height = bestH,
                    cx = bestX + bestW / 2,
                    cy = bestY + bestH / 2,
                    scale = Math.Round(bestScale, 2),
                    screenWidth = sw,
                    screenHeight = sh,
                    originX = originX,
                    originY = originY
                };
            }
        }
        finally
        {
            if (sBmp != null) sBmp.Dispose();
        }
    }
}
"@

# ---- Precompiled C# Helper DLL Cache (eliminates ~850ms csc.exe cold-start cliff) ----
$script:HubWin32DllCached = $false
$refAssemblies = @("System.Drawing", "System.Windows.Forms")
$tempDir = [System.IO.Path]::GetTempPath()
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
  $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($cs))
  $hash16 = ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant().Substring(0, 16)
} finally {
  $sha.Dispose()
}
$dllName = "gemini-hub-win32-helper-$hash16.dll"
$dllPath = Join-Path $tempDir $dllName
$loadedHelper = $false

if (Test-Path -LiteralPath $dllPath) {
  try {
    Add-Type -Path $dllPath
    if ($null -ne ("HubWin32Desktop" -as [type])) {
      $loadedHelper = $true
      $script:HubWin32DllCached = $true
    }
  } catch {
    try { Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue } catch {}
  }
}

if (-not $loadedHelper) {
  Add-Type -AssemblyName System.Drawing
  Add-Type -AssemblyName System.Windows.Forms
  $tmpDll = $null
  try {
    $tmpDll = Join-Path $tempDir ("gemini-hub-win32-helper-$hash16.$PID.$([Guid]::NewGuid().ToString('N').Substring(0, 8)).tmp.dll")
    Add-Type -TypeDefinition $cs -OutputAssembly $tmpDll -OutputType Library -ReferencedAssemblies $refAssemblies
    if (Test-Path -LiteralPath $tmpDll) {
      try {
        if (-not (Test-Path -LiteralPath $dllPath)) {
          [System.IO.File]::Move($tmpDll, $dllPath)
        } else {
          Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
        }
      } catch {
        try { Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
    if (Test-Path -LiteralPath $dllPath) {
      Add-Type -Path $dllPath
      if ($null -ne ("HubWin32Desktop" -as [type])) {
        $loadedHelper = $true
      }
    }
    try {
      Get-ChildItem -LiteralPath $tempDir -Filter "gemini-hub-win32-helper-*.dll" -File -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Name -ne $dllName) {
          try { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue } catch {}
        }
      }
    } catch {}
  } catch {
    try {
      if ($tmpDll -and (Test-Path -LiteralPath $tmpDll)) {
        Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }
}

if (-not $loadedHelper) {
  Add-Type -TypeDefinition $cs -ReferencedAssemblies $refAssemblies
}

# ---- Lazy-loaded & cached WinRT OcrEngine inside persistent worker (zero PS cold start, zero disk PNG) ----
$script:HubOcrReady = $false
$script:HubOcrAsTask = $null
$script:HubOcrEngine = $null
$script:LastOcrCache = @{ Key = ""; Hash = ""; Ts = [DateTime]::MinValue; Result = $null }

function Ensure-WinRtOcr {
  if ($script:HubOcrReady -and $null -ne $script:HubOcrEngine) { return }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType=WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

  $script:HubOcrAsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  # On English Windows systems, supplement/prefer zh-Hans-CN if installed so both Chinese + English text are recognized
  $userTag = if ($engine -and $engine.RecognizerLanguage) { [string]$engine.RecognizerLanguage.LanguageTag } else { "" }
  if (-not $engine -or ($userTag -notlike "zh*")) {
    try {
      $zhLang = [Windows.Globalization.Language]::new("zh-Hans-CN")
      $zhEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($zhLang)
      if ($zhEngine) { $engine = $zhEngine }
    } catch {}
  }
  if (-not $engine) {
    foreach ($tag in @("zh-Hans-CN", "en-US")) {
      try {
        $lang = [Windows.Globalization.Language]::new($tag)
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
        if ($engine) { break }
      } catch {}
    }
  }
  if (-not $engine) {
    throw "No Windows WinRT OCR language pack available on this machine."
  }
  $script:HubOcrEngine = $engine
  $script:HubOcrReady = $true
}

function Await-WinRtTask($WinRtTask, $ResultType) {
  $netTask = $script:HubOcrAsTask.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}

function Parse-OcrCropSpec {
  param(
    $CropVal,
    [int]$CropXArg = 0,
    [int]$CropYArg = 0,
    [int]$CropWArg = 0,
    [int]$CropHArg = 0
  )
  $inv = [System.Globalization.CultureInfo]::InvariantCulture
  $style = [System.Globalization.NumberStyles]::Float
  $obj = $null

  if ($null -ne $CropVal) {
    if ($CropVal -is [string]) {
      $trimmed = $CropVal.Trim()
      if ($trimmed.Length -gt 0) {
        if ($trimmed.StartsWith("{")) {
          try { $obj = $trimmed | ConvertFrom-Json } catch { $obj = $null }
        } else {
          $parts = $trimmed -split ','
          if ($parts.Count -eq 4) {
            $vals = New-Object double[] 4
            $allOk = $true
            for ($i = 0; $i -lt 4; $i++) {
              $v = 0.0
              if (-not [double]::TryParse($parts[$i].Trim(), $style, $inv, [ref]$v) -or [double]::IsNaN($v) -or [double]::IsInfinity($v)) {
                $allOk = $false
                break
              }
              $vals[$i] = $v
            }
            if ($allOk -and $vals[0] -ge 0 -and $vals[1] -ge 0 -and $vals[2] -gt 0 -and $vals[3] -gt 0) {
              return $vals
            }
          }
        }
      }
    } elseif ($CropVal -is [System.Collections.IDictionary] -or $CropVal -is [psobject]) {
      $obj = $CropVal
    }
  }

  if ($null -ne $obj) {
    $rawX = if ($obj -is [System.Collections.IDictionary]) { $obj["x"] } else { $obj.x }
    $rawY = if ($obj -is [System.Collections.IDictionary]) { $obj["y"] } else { $obj.y }
    $rawW = if ($obj -is [System.Collections.IDictionary]) {
      if ($obj.Contains("w")) { $obj["w"] } else { $obj["width"] }
    } else {
      if ($null -ne $obj.w) { $obj.w } else { $obj.width }
    }
    $rawH = if ($obj -is [System.Collections.IDictionary]) {
      if ($obj.Contains("h")) { $obj["h"] } else { $obj["height"] }
    } else {
      if ($null -ne $obj.h) { $obj.h } else { $obj.height }
    }
    $cx = 0.0; $cy = 0.0; $cw = 0.0; $ch = 0.0
    if ($null -ne $rawX -and $null -ne $rawY -and $null -ne $rawW -and $null -ne $rawH -and
        [double]::TryParse([string]$rawX, $style, $inv, [ref]$cx) -and
        [double]::TryParse([string]$rawY, $style, $inv, [ref]$cy) -and
        [double]::TryParse([string]$rawW, $style, $inv, [ref]$cw) -and
        [double]::TryParse([string]$rawH, $style, $inv, [ref]$ch) -and
        -not [double]::IsNaN($cx) -and -not [double]::IsInfinity($cx) -and
        -not [double]::IsNaN($cy) -and -not [double]::IsInfinity($cy) -and
        -not [double]::IsNaN($cw) -and -not [double]::IsInfinity($cw) -and
        -not [double]::IsNaN($ch) -and -not [double]::IsInfinity($ch) -and
        $cx -ge 0 -and $cy -ge 0 -and $cw -gt 0 -and $ch -gt 0) {
      return [double[]]@($cx, $cy, $cw, $ch)
    }
  }

  if ($CropWArg -gt 0 -and $CropHArg -gt 0 -and $CropXArg -ge 0 -and $CropYArg -ge 0) {
    return [double[]]@([double]$CropXArg, [double]$CropYArg, [double]$CropWArg, [double]$CropHArg)
  }
  return $null
}

function Invoke-WinRtOcrAction {
  param(
    [int]$PidArg = 0,
    [long]$WinIdArg = 0,
    [string]$ImgPathArg = "",
    [string]$QueryArg = "",
    $CropArg = $null,
    [int]$CropXArg = 0,
    [int]$CropYArg = 0,
    [int]$CropWArg = 0,
    [int]$CropHArg = 0,
    [int]$NoCacheArg = 0
  )
  $fullImgPath = if ($ImgPathArg) { [System.IO.Path]::GetFullPath($ImgPathArg) } else { "" }
  $cropVals = Parse-OcrCropSpec -CropVal $CropArg -CropXArg $CropXArg -CropYArg $CropYArg -CropWArg $CropWArg -CropHArg $CropHArg
  $hasCrop = ($null -ne $cropVals)
  $cX = if ($hasCrop) { $cropVals[0] } else { 0.0 }
  $cY = if ($hasCrop) { $cropVals[1] } else { 0.0 }
  $cW = if ($hasCrop) { $cropVals[2] } else { 0.0 }
  $cH = if ($hasCrop) { $cropVals[3] } else { 0.0 }

  $prep = $null
  $stream = $null
  $writer = $null
  $bitmap = $null
  $parsedLines = $null
  $cacheHit = $false

  try {
    $prep = [HubWin32Desktop]::PrepareOcrBitmap($PidArg, $WinIdArg, $fullImgPath, $hasCrop, $cX, $cY, $cW, $cH)
    $cropKey = if ($prep.cropped) { "$($prep.cropX),$($prep.cropY),$($prep.cropW),$($prep.cropH)" } else { "full" }
    $scaleKey = "$($prep.fullWidth)x$($prep.fullHeight):$($prep.cropW)x$($prep.cropH)"
    $targetKey = if ($fullImgPath) { "file:$fullImgPath" } else { "live:${PidArg}:${WinIdArg}" }
    $cacheKey = "$targetKey|$cropKey|$scaleKey"
    $now = [DateTime]::UtcNow
    $ageMs = ($now - $script:LastOcrCache.Ts).TotalMilliseconds

    if (($NoCacheArg -eq 0) -and
        ($null -ne $script:LastOcrCache.Result) -and
        ($script:LastOcrCache.Key -eq $cacheKey) -and
        ($script:LastOcrCache.Hash -eq $prep.hash) -and
        ($ageMs -ge 0) -and
        ($ageMs -le 5000)) {
      $parsedLines = $script:LastOcrCache.Result
      $cacheHit = $true
    } else {
      Ensure-WinRtOcr
      $pngBytes = [HubWin32Desktop]::EncodeBitmapToPngBytes($prep.bitmap)
      $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
      $writer = [Windows.Storage.Streams.DataWriter]::new($stream.GetOutputStreamAt(0))
      $writer.WriteBytes($pngBytes)
      $null = Await-WinRtTask ($writer.StoreAsync()) ([uint32])
      $stream.Seek(0)

      $decoder = Await-WinRtTask ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $decW = [int]$decoder.PixelWidth
      $decH = [int]$decoder.PixelHeight
      $invScaleX = 1.0
      $invScaleY = 1.0
      $maxDim = 4096
      try {
        $engineMax = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
        if ($engineMax -gt 0) { $maxDim = $engineMax }
      } catch {}
      if ($decW -gt $maxDim -or $decH -gt $maxDim) {
        $scale = [Math]::Min([double]$maxDim / [double]$decW, [double]$maxDim / [double]$decH)
        $scaledW = [uint32][Math]::Max(1, [Math]::Floor($decW * $scale))
        $scaledH = [uint32][Math]::Max(1, [Math]::Floor($decH * $scale))
        $transform = [Windows.Graphics.Imaging.BitmapTransform]::new()
        $transform.ScaledWidth = $scaledW
        $transform.ScaledHeight = $scaledH
        $transform.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Fant
        $bitmap = Await-WinRtTask ($decoder.GetSoftwareBitmapAsync(
          $decoder.BitmapPixelFormat,
          $decoder.BitmapAlphaMode,
          $transform,
          [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
          [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
        )) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $invScaleX = [double]$decW / [double]$scaledW
        $invScaleY = [double]$decH / [double]$scaledH
      } else {
        $bitmap = Await-WinRtTask ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      }
      $ocrResult = Await-WinRtTask ($script:HubOcrEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

      $offX = [double]$prep.cropX
      $offY = [double]$prep.cropY
      $parsedLines = New-Object System.Collections.ArrayList
      foreach ($line in $ocrResult.Lines) {
        $minX = [double]::PositiveInfinity
        $minY = [double]::PositiveInfinity
        $maxX = 0.0
        $maxY = 0.0
        $wordSpans = @()
        $sb = [System.Text.StringBuilder]::new()
        $prevWordText = ""
        foreach ($w in $line.Words) {
          $r = $w.BoundingRect
          $rx = ($r.X * $invScaleX) + $offX
          $ry = ($r.Y * $invScaleY) + $offY
          $rw = $r.Width * $invScaleX
          $rh = $r.Height * $invScaleY
          if ($rx -lt $minX) { $minX = $rx }
          if ($ry -lt $minY) { $minY = $ry }
          if (($rx + $rw) -gt $maxX) { $maxX = $rx + $rw }
          if (($ry + $rh) -gt $maxY) { $maxY = $ry + $rh }
          $wt = [string]$w.Text
          if ($sb.Length -gt 0) {
            $prevIsCjk = $prevWordText -match '[\u4e00-\u9fff]$'
            $currIsCjk = $wt -match '^[\u4e00-\u9fff]'
            if (-not ($prevIsCjk -and $currIsCjk)) {
              [void]$sb.Append(' ')
            }
          }
          $sIdx = $sb.Length
          [void]$sb.Append($wt)
          $eIdx = $sb.Length
          $wordSpans += [pscustomobject]@{ start = $sIdx; end = $eIdx; x = $rx; y = $ry; w = $rw; h = $rh }
          $prevWordText = $wt
        }
        if ([double]::IsInfinity($minX)) { continue }
        $wVal = [Math]::Round($maxX - $minX)
        $hVal = [Math]::Round($maxY - $minY)
        $xVal = [Math]::Round($minX)
        $yVal = [Math]::Round($minY)
        $cx = [Math]::Round($minX + ($maxX - $minX) / 2.0)
        $cy = [Math]::Round($minY + ($maxY - $minY) / 2.0)
        $compactText = if ($sb.Length -gt 0) { $sb.ToString() } else { ($line.Text -replace '(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])', '') }
        $item = [ordered]@{
          text = $compactText
          x = $xVal
          y = $yVal
          width = $wVal
          height = $hVal
          cx = $cx
          cy = $cy
        }
        [void]$parsedLines.Add([pscustomobject]@{
          item = $item
          compactText = $compactText
          rawText = [string]$line.Text
          wordSpans = $wordSpans
        })
      }

      $script:LastOcrCache = @{
        Key = $cacheKey
        Hash = $prep.hash
        Ts = [DateTime]::UtcNow
        Result = $parsedLines
      }
    }

    $linesOut = @()
    $matchesOut = @()
    $terms = @()
    if ($QueryArg) {
      $terms = ($QueryArg -split '\|') | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 }
    }

    foreach ($entry in $parsedLines) {
      $item = $entry.item
      $compactText = $entry.compactText
      $linesOut += $item

      if ($terms.Count -gt 0) {
        $matchedItem = $null
        foreach ($t in $terms) {
          $hitIdx = $compactText.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase)
          if ($hitIdx -ge 0) {
            $hitEnd = $hitIdx + $t.Length
            $mMinX = [double]::PositiveInfinity
            $mMinY = [double]::PositiveInfinity
            $mMaxX = 0.0
            $mMaxY = 0.0
            foreach ($sp in $entry.wordSpans) {
              if ($sp.end -gt $hitIdx -and $sp.start -lt $hitEnd) {
                if ($sp.x -lt $mMinX) { $mMinX = $sp.x }
                if ($sp.y -lt $mMinY) { $mMinY = $sp.y }
                if (($sp.x + $sp.w) -gt $mMaxX) { $mMaxX = $sp.x + $sp.w }
                if (($sp.y + $sp.h) -gt $mMaxY) { $mMaxY = $sp.y + $sp.h }
              }
            }
            if (-not [double]::IsInfinity($mMinX)) {
              $matchedItem = [ordered]@{
                text = $compactText
                matchedTerm = $t
                x = [Math]::Round($mMinX)
                y = [Math]::Round($mMinY)
                width = [Math]::Round($mMaxX - $mMinX)
                height = [Math]::Round($mMaxY - $mMinY)
                cx = [Math]::Round($mMinX + ($mMaxX - $mMinX) / 2.0)
                cy = [Math]::Round($mMinY + ($mMaxY - $mMinY) / 2.0)
              }
            } else {
              $matchedItem = $item
            }
            break
          }
          if ($entry.rawText.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $matchedItem = $item
            break
          }
        }
        if ($null -ne $matchedItem) {
          $matchesOut += $matchedItem
        }
      }
    }

    $maxLines = if ($terms.Count -gt 0 -and $matchesOut.Count -gt 0) { 40 } else { 80 }
    $selectedLines = @()
    for ($i = 0; $i -lt $linesOut.Count -and $i -lt $maxLines; $i++) {
      $selectedLines += $linesOut[$i]
    }

    $res = [ordered]@{
      ok = $true
      backend = "win32-worker-ocr"
      width = $prep.fullWidth
      height = $prep.fullHeight
      originX = $prep.originX
      originY = $prep.originY
      lineCount = $linesOut.Count
      query = $QueryArg
      matches = $matchesOut
      lines = $selectedLines
      cacheHit = $cacheHit
      dllCached = $script:HubWin32DllCached
    }
    if ($prep.cropped) {
      $res["cropApplied"] = [ordered]@{
        x = $prep.cropX
        y = $prep.cropY
        width = $prep.cropW
        height = $prep.cropH
      }
    }
    return $res
  } finally {
    if ($bitmap) { try { $bitmap.Dispose() } catch {} }
    if ($writer) { try { $writer.DetachStream() | Out-Null; $writer.Dispose() } catch {} }
    if ($stream) { try { $stream.Dispose() } catch {} }
    if ($prep -and $prep.bitmap) { try { $prep.bitmap.Dispose() } catch {} }
  }
}

function Invoke-DesktopAction {
  param(
    [string]$Act,
    [string]$AppArg = "",
    [int]$PidArg = 0,
    [long]$WinIdArg = 0,
    [int]$OnScreenArg = 1,
    [string]$OutPathArg = "",
    [int]$MaxDimArg = 0,
    [string]$FmtArg = "png",
    [int]$QualArg = 78,
    [int]$CropXArg = 0,
    [int]$CropYArg = 0,
    [int]$CropWArg = 0,
    [int]$CropHArg = 0,
    $CropArg = $null,
    [int]$NoCacheArg = 0,
    [string]$DiffHashArg = "",
    [double]$XArg = 0,
    [double]$YArg = 0,
    [double]$ToXArg = 0,
    [double]$ToYArg = 0,
    [int]$DurArg = 500,
    [int]$StepsArg = 20,
    [int]$HasPtArg = 0,
    [string]$BtnArg = "left",
    [int]$CntArg = 1,
    [string]$TxtB64Arg = "",
    [string]$KeysArg = "",
    [string]$KeysB64Arg = "",
    [string]$DirArg = "down",
    [int]$AmtArg = 3,
    [string]$ByArg = "line",
    [int]$IncTxtArg = 1,
    [string]$ImgPathArg = "",
    [string]$FilePathArg = "",
    [string]$QueryArg = "",
    [string]$TplPathArg = "",
    [double]$ThreshArg = 0.80,
    [string]$ScalesArg = "1.0",
    [int]$EnableArg = 1
  )

  switch ($Act) {
    "list-windows" {
      $wins = [HubWin32Desktop]::ListWindows($AppArg, $PidArg, ($OnScreenArg -ne 0))
      $items = @()
      foreach ($w in $wins) {
        $items += [ordered]@{
          pid = $w.pid
          window_id = $w.window_id
          app_name = $w.app_name
          title = $w.title
          bounds = [ordered]@{
            x = $w.x
            y = $w.y
            width = $w.width
            height = $w.height
          }
          visible = $w.visible
          minimized = $w.minimized
        }
      }
      $payload = [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        dllCached = $script:HubWin32DllCached
        count = $items.Count
        windows = $items
      }
      if ($items.Count -eq 0) {
        $payload["warning"] = "No visible top-level windows detected (interactive Windows desktop session may be locked or RDP-disconnected)."
      }
      return $payload
    }
    "capture" {
      if (-not $OutPathArg) { throw "Missing -OutPath for capture action" }
      $fullOut = [System.IO.Path]::GetFullPath($OutPathArg)
      $parentDir = [System.IO.Path]::GetDirectoryName($fullOut)
      if ($parentDir -and -not (Test-Path $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
      }
      $cap = [HubWin32Desktop]::CaptureSmart($PidArg, $WinIdArg, $fullOut, $MaxDimArg, $FmtArg, $QualArg, $CropXArg, $CropYArg, $CropWArg, $CropHArg, $DiffHashArg)
      $sx = if ($cap.width -gt 0) { [Math]::Round([double]$cap.originalWidth / [double]$cap.width, 4) } else { 1.0 }
      $sy = if ($cap.height -gt 0) { [Math]::Round([double]$cap.originalHeight / [double]$cap.height, 4) } else { 1.0 }
      if ($cap.unchanged) {
        return [ordered]@{
          ok = $true
          unchanged = $true
          hash = $cap.hash
          format = $cap.format
          width = $cap.width
          height = $cap.height
          originalWidth = $cap.originalWidth
          originalHeight = $cap.originalHeight
          originX = $cap.originX
          originY = $cap.originY
          scaleX = $sx
          scaleY = $sy
        }
      }
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        outPath = $fullOut
        format = $cap.format
        hash = $cap.hash
        bytes = $cap.bytes
        width = $cap.width
        height = $cap.height
        originalWidth = $cap.originalWidth
        originalHeight = $cap.originalHeight
        originX = $cap.originX
        originY = $cap.originY
        scaleX = $sx
        scaleY = $sy
      }
    }
    "prepare-image" {
      if (-not $ImgPathArg) { throw "Missing -ImagePath for prepare-image action" }
      if (-not $OutPathArg) { throw "Missing -OutPath for prepare-image action" }
      $fullIn = [System.IO.Path]::GetFullPath($ImgPathArg)
      $fullOut = [System.IO.Path]::GetFullPath($OutPathArg)
      $parentDir = [System.IO.Path]::GetDirectoryName($fullOut)
      if ($parentDir -and -not (Test-Path $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
      }
      $dims = [HubWin32Desktop]::PrepareImageForVision($fullIn, $fullOut, $MaxDimArg, $QualArg, $CropXArg, $CropYArg, $CropWArg, $CropHArg)
      return [ordered]@{
        ok = $true
        outPath = $fullOut
        origW = $dims[0]
        origH = $dims[1]
        sentW = $dims[2]
        sentH = $dims[3]
        cropX = $dims[4]
        cropY = $dims[5]
        fullW = $dims[6]
        fullH = $dims[7]
      }
    }
    "ocr" {
      return (Invoke-WinRtOcrAction -PidArg $PidArg -WinIdArg $WinIdArg -ImgPathArg $ImgPathArg -QueryArg $QueryArg -CropArg $CropArg -CropXArg $CropXArg -CropYArg $CropYArg -CropWArg $CropWArg -CropHArg $CropHArg -NoCacheArg $NoCacheArg)
    }
    "template-match" {
      if (-not $TplPathArg) { throw "Missing -TemplatePath for template-match action" }
      $fullTpl = [System.IO.Path]::GetFullPath($TplPathArg)
      $scaleVals = [double[]]@(
        $ScalesArg -split ',' |
          ForEach-Object { $_.Trim() } |
          Where-Object { $_.Length -gt 0 } |
          ForEach-Object {
            $v = 0.0
            if ([double]::TryParse($_, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$v) -and $v -gt 0.05 -and $v -le 5.0) {
              $v
            }
          }
      )
      if ($scaleVals.Length -eq 0) {
        throw "No valid scale factors (expected positive numbers in 0.05..5.0, e.g. '1.0' or '0.8,1.0,1.2')."
      }
      $res = [HubWin32Desktop]::MatchTemplate($PidArg, $WinIdArg, $ImgPathArg, $fullTpl, $ThreshArg, $scaleVals)
      return [ordered]@{
        ok = $true
        backend = "win32-worker-template-match"
        found = $res.found
        score = $res.score
        threshold = $res.threshold
        x = $res.x
        y = $res.y
        width = $res.width
        height = $res.height
        cx = $res.cx
        cy = $res.cy
        scale = $res.scale
        screenWidth = $res.screenWidth
        screenHeight = $res.screenHeight
        originX = $res.originX
        originY = $res.originY
      }
    }
    "wake-lock" {
      $prev = [HubWin32Desktop]::SetWakeLock($EnableArg -ne 0)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        enabled = ($EnableArg -ne 0)
        prevState = $prev
      }
    }
    "bring-to-front" {
      $hwnd = [HubWin32Desktop]::BringToFront($PidArg, $WinIdArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        pid = $PidArg
        window_id = $hwnd
      }
    }
    "click" {
      $pos = [HubWin32Desktop]::Click($PidArg, $WinIdArg, $XArg, $YArg, $BtnArg, $CntArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        screenX = $pos[0]
        screenY = $pos[1]
        button = $BtnArg
        count = $CntArg
      }
    }
    "drag" {
      $pos = [HubWin32Desktop]::Drag($PidArg, $WinIdArg, $XArg, $YArg, $ToXArg, $ToYArg, $BtnArg, $DurArg, $StepsArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        fromScreenX = $pos[0]
        fromScreenY = $pos[1]
        toScreenX = $pos[2]
        toScreenY = $pos[3]
        button = $BtnArg
        durationMs = $DurArg
        steps = $StepsArg
      }
    }
    "type-text" {
      $decodedText = ""
      if ($TxtB64Arg) {
        $decodedText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($TxtB64Arg))
      }
      $charsTyped = [HubWin32Desktop]::TypeText($PidArg, $WinIdArg, ($HasPtArg -ne 0), $XArg, $YArg, $decodedText)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        charsTyped = $charsTyped
      }
    }
    "hotkey" {
      $sentKeys = $null
      if ($KeysB64Arg) {
        $decodedJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($KeysB64Arg))
        $parsedKeys = @($decodedJson | ConvertFrom-Json)
        $strKeys = New-Object string[] $parsedKeys.Count
        for ($i = 0; $i -lt $parsedKeys.Count; $i++) {
          $strKeys[$i] = [string]$parsedKeys[$i]
        }
        $sentKeys = [HubWin32Desktop]::SendHotkeyArray($PidArg, $WinIdArg, $strKeys)
      } else {
        $sentKeys = [HubWin32Desktop]::SendHotkey($PidArg, $WinIdArg, $KeysArg)
      }
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        keys = $sentKeys
      }
    }
    "scroll" {
      $res = [HubWin32Desktop]::Scroll($PidArg, $WinIdArg, ($HasPtArg -ne 0), $XArg, $YArg, $DirArg, $AmtArg, $ByArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        direction = $DirArg
        amount = $AmtArg
        by = $ByArg
        steps = $res[2]
        screenX = $res[0]
        screenY = $res[1]
      }
    }
    "clipboard-read" {
      $clip = [HubWin32Desktop]::ClipboardRead($IncTxtArg -ne 0)
      $payload = [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        has_text = $clip["has_text"]
        has_image = $clip["has_image"]
        has_files = $clip["has_files"]
      }
      if ($clip.ContainsKey("text")) { $payload["text"] = $clip["text"] }
      if ($clip.ContainsKey("files")) { $payload["files"] = $clip["files"] }
      return $payload
    }
    "clipboard-write" {
      $decodedText = ""
      if ($TxtB64Arg) {
        $decodedText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($TxtB64Arg))
      }
      $kind = [HubWin32Desktop]::ClipboardWrite($decodedText, $ImgPathArg, $FilePathArg)
      return [ordered]@{
        ok = $true
        backend = "win32-native-fallback"
        written = $kind
        textLength = $decodedText.Length
      }
    }
    default {
      throw "Unsupported win32-desktop action: $Act"
    }
  }
}

if ($Action -eq "worker") {
  [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::Out.WriteLine(([ordered]@{ ready = $true; backend = "win32-native-fallback"; pid = $PID; dllCached = $script:HubWin32DllCached } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if (-not $line.Trim()) { continue }
    $reqId = $null
    try {
      $req = $line | ConvertFrom-Json
      $reqId = $req.id
      $reqAct = [string]$req.Action
      if ($reqAct -eq "ping") {
        [Console]::Out.WriteLine(([ordered]@{ id = $reqId; ok = $true; result = [ordered]@{ pong = $true } } | ConvertTo-Json -Depth 4 -Compress))
        [Console]::Out.Flush()
        continue
      }
      if ($reqAct -eq "quit") {
        [Console]::Out.WriteLine(([ordered]@{ id = $reqId; ok = $true; result = [ordered]@{ bye = $true } } | ConvertTo-Json -Depth 4 -Compress))
        [Console]::Out.Flush()
        break
      }
      $invokeParams = @{ Act = $reqAct }
      if ($null -ne $req.App) { $invokeParams.AppArg = [string]$req.App }
      if ($null -ne $req.TargetPid) { $invokeParams.PidArg = [int]$req.TargetPid }
      if ($null -ne $req.WindowId) { $invokeParams.WinIdArg = [long]$req.WindowId }
      if ($null -ne $req.OnScreenOnly) { $invokeParams.OnScreenArg = [int]$req.OnScreenOnly }
      if ($null -ne $req.OutPath) { $invokeParams.OutPathArg = [string]$req.OutPath }
      if ($null -ne $req.MaxDimension) { $invokeParams.MaxDimArg = [int]$req.MaxDimension }
      if ($null -ne $req.Format) { $invokeParams.FmtArg = [string]$req.Format }
      if ($null -ne $req.Quality) { $invokeParams.QualArg = [int]$req.Quality }
      if ($null -ne $req.CropX) { $invokeParams.CropXArg = [int]$req.CropX }
      if ($null -ne $req.CropY) { $invokeParams.CropYArg = [int]$req.CropY }
      if ($null -ne $req.CropW) { $invokeParams.CropWArg = [int]$req.CropW }
      if ($null -ne $req.CropH) { $invokeParams.CropHArg = [int]$req.CropH }
      if ($null -ne $req.Crop) { $invokeParams.CropArg = $req.Crop }
      if ($null -ne $req.NoCache) { $invokeParams.NoCacheArg = if ($req.NoCache -is [bool]) { if ($req.NoCache) { 1 } else { 0 } } else { [int]$req.NoCache } }
      if ($null -ne $req.DiffHash) { $invokeParams.DiffHashArg = [string]$req.DiffHash }
      if ($null -ne $req.X) { $invokeParams.XArg = [double]$req.X }
      if ($null -ne $req.Y) { $invokeParams.YArg = [double]$req.Y }
      if ($null -ne $req.ToX) { $invokeParams.ToXArg = [double]$req.ToX }
      if ($null -ne $req.ToY) { $invokeParams.ToYArg = [double]$req.ToY }
      if ($null -ne $req.DurationMs) { $invokeParams.DurArg = [int]$req.DurationMs }
      if ($null -ne $req.Steps) { $invokeParams.StepsArg = [int]$req.Steps }
      if ($null -ne $req.HasPoint) { $invokeParams.HasPtArg = [int]$req.HasPoint }
      if ($null -ne $req.Button) { $invokeParams.BtnArg = [string]$req.Button }
      if ($null -ne $req.Count) { $invokeParams.CntArg = [int]$req.Count }
      if ($null -ne $req.TextB64) { $invokeParams.TxtB64Arg = [string]$req.TextB64 }
      if ($null -ne $req.Keys) { $invokeParams.KeysArg = [string]$req.Keys }
      if ($null -ne $req.KeysB64) { $invokeParams.KeysB64Arg = [string]$req.KeysB64 }
      if ($null -ne $req.Direction) { $invokeParams.DirArg = [string]$req.Direction }
      if ($null -ne $req.Amount) { $invokeParams.AmtArg = [int]$req.Amount }
      if ($null -ne $req.By) { $invokeParams.ByArg = [string]$req.By }
      if ($null -ne $req.IncludeText) { $invokeParams.IncTxtArg = [int]$req.IncludeText }
      if ($null -ne $req.ImagePath) { $invokeParams.ImgPathArg = [string]$req.ImagePath }
      if ($null -ne $req.FilePath) { $invokeParams.FilePathArg = [string]$req.FilePath }
      if ($null -ne $req.Query) { $invokeParams.QueryArg = [string]$req.Query }
      if ($null -ne $req.TemplatePath) { $invokeParams.TplPathArg = [string]$req.TemplatePath }
      if ($null -ne $req.Threshold) {
        $tv = 0.80
        if ([double]::TryParse([string]$req.Threshold, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$tv)) {
          $invokeParams.ThreshArg = $tv
        }
      }
      if ($null -ne $req.Scales) { $invokeParams.ScalesArg = [string]$req.Scales }
      if ($null -ne $req.Enable) { $invokeParams.EnableArg = [int]$req.Enable }
      $rawRes = @(Invoke-DesktopAction @invokeParams)
      $res = if ($rawRes.Count -gt 0) { $rawRes[-1] } else { $null }
      [Console]::Out.WriteLine(([ordered]@{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Depth 6 -Compress))
    } catch {
      [Console]::Out.WriteLine(([ordered]@{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Depth 4 -Compress))
    }
    [Console]::Out.Flush()
  }
  exit 0
}

$singleRaw = @(Invoke-DesktopAction `
  -Act $Action `
  -AppArg $App `
  -PidArg $TargetPid `
  -WinIdArg $WindowId `
  -OnScreenArg $OnScreenOnly `
  -OutPathArg $OutPath `
  -MaxDimArg $MaxDimension `
  -FmtArg $Format `
  -QualArg $Quality `
  -CropXArg $CropX `
  -CropYArg $CropY `
  -CropWArg $CropW `
  -CropHArg $CropH `
  -CropArg $Crop `
  -NoCacheArg $NoCache `
  -DiffHashArg $DiffHash `
  -XArg $X `
  -YArg $Y `
  -ToXArg $ToX `
  -ToYArg $ToY `
  -DurArg $DurationMs `
  -StepsArg $Steps `
  -HasPtArg $HasPoint `
  -BtnArg $Button `
  -CntArg $Count `
  -TxtB64Arg $TextB64 `
  -KeysArg $Keys `
  -KeysB64Arg $KeysB64 `
  -DirArg $Direction `
  -AmtArg $Amount `
  -ByArg $By `
  -IncTxtArg $IncludeText `
  -ImgPathArg $ImagePath `
  -FilePathArg $FilePath `
  -QueryArg $Query `
  -TplPathArg $TemplatePath `
  -ThreshArg $Threshold `
  -ScalesArg $Scales `
  -EnableArg $Enable)
$singleResult = if ($singleRaw.Count -gt 0) { $singleRaw[-1] } else { $null }
[Console]::Out.WriteLine(($singleResult | ConvertTo-Json -Depth 5 -Compress))
