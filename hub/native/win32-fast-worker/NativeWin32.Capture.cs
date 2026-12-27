using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Windows.Globalization;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Security.Cryptography;

namespace Win32FastWorker;


internal static partial class NativeWin32
{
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

    public static Bitmap CaptureRawBitmap(int pid, long windowId, out int originX, out int originY, PixelFormat pixelFormat = PixelFormat.Format32bppRgb)
    {
        originX = 0;
        originY = 0;
        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero)
            {
                throw new Exception($"Target window not found for pid={pid}, window_id={windowId}");
            }
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(80);
            }
            if (!GetWindowRect(hWnd, out RECT rect))
            {
                throw new Exception($"GetWindowRect failed for window_id={hWnd.ToInt64()}");
            }
            int w = Math.Max(1, rect.Right - rect.Left);
            int h = Math.Max(1, rect.Bottom - rect.Top);
            Bitmap raw = new Bitmap(w, h, pixelFormat);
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
                    using Graphics g = Graphics.FromImage(raw);
                    g.CopyFromScreen(rect.Left, rect.Top, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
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
            Bitmap raw = new Bitmap(w, h, pixelFormat);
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

    // Fast lock-free 8x8 grid luminance hash via direct LockBits strided sampling (<0.1ms on 4K!)
    public static unsafe string ComputeGridHash8x8(Bitmap bmp)
    {
        int w = bmp.Width;
        int h = bmp.Height;
        var rect = new Rectangle(0, 0, w, h);
        PixelFormat fmt = bmp.PixelFormat;
        bool is32 = fmt == PixelFormat.Format32bppArgb || fmt == PixelFormat.Format32bppPArgb || fmt == PixelFormat.Format32bppRgb;
        PixelFormat lockFmt = is32 ? fmt : PixelFormat.Format24bppRgb;
        int bpp = is32 ? 4 : 3;

        BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, lockFmt);
        try
        {
            int stride = data.Stride;
            byte* basePtr = (byte*)data.Scan0;
            char[] hex = new char[64];
            const string digits = "0123456789abcdef";
            int idx = 0;

            for (int gy = 0; gy < 8; gy++)
            {
                int yStart = (gy * h) / 8;
                int yEnd = Math.Max(yStart + 1, ((gy + 1) * h) / 8);
                int ySpan = yEnd - yStart;
                for (int gx = 0; gx < 8; gx++)
                {
                    int xStart = (gx * w) / 8;
                    int xEnd = Math.Max(xStart + 1, ((gx + 1) * w) / 8);
                    int xSpan = xEnd - xStart;

                    int sum = 0;
                    int count = 0;
                    // Sample a 4x4 subgrid within each 8x8 cell (1024 total pixel reads -> <0.05ms, detects localized diffs!)
                    for (int sy = 0; sy < 4; sy++)
                    {
                        int py = yStart + ((sy * 2 + 1) * ySpan) / 8;
                        if (py >= h) py = h - 1;
                        byte* row = basePtr + (py * stride);
                        for (int sx = 0; sx < 4; sx++)
                        {
                            int px = xStart + ((sx * 2 + 1) * xSpan) / 8;
                            if (px >= w) px = w - 1;
                            byte* p = row + (px * bpp);
                            sum += (p[2] * 77 + p[1] * 150 + p[0] * 29) >> 8;
                            count++;
                        }
                    }
                    int lum = count > 0 ? (sum / count) : 0;
                    hex[idx++] = digits[(lum >> 4) & 0x0f];
                }
            }
            return new string(hex);
        }
        finally
        {
            bmp.UnlockBits(data);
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
                using var encParams = new EncoderParameters(1);
                encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)q);
                bmp.Save(outPath, codec, encParams);
                return;
            }
            bmp.Save(outPath, ImageFormat.Jpeg);
            return;
        }
        bmp.Save(outPath, ImageFormat.Png);
    }

    private static Rectangle ResolveCropRect(int fullW, int fullH, double[] cropVals)
    {
        double cropX = cropVals[0];
        double cropY = cropVals[1];
        double cropW = cropVals[2];
        double cropH = cropVals[3];
        bool isNorm = (cropX <= 1.0 && cropY <= 1.0 && cropW <= 1.0 && cropH <= 1.0);
        int rx = isNorm ? (int)Math.Round(cropX * fullW) : (int)Math.Round(cropX);
        int ry = isNorm ? (int)Math.Round(cropY * fullH) : (int)Math.Round(cropY);
        int rw = isNorm ? (int)Math.Round(cropW * fullW) : (int)Math.Round(cropW);
        int rh = isNorm ? (int)Math.Round(cropH * fullH) : (int)Math.Round(cropH);
        rx = Math.Max(0, Math.Min(fullW - 1, rx));
        ry = Math.Max(0, Math.Min(fullH - 1, ry));
        rw = Math.Max(1, Math.Min(rw, fullW - rx));
        rh = Math.Max(1, Math.Min(rh, fullH - ry));
        return new Rectangle(rx, ry, rw, rh);
    }

    public sealed class CaptureResult
    {
        public bool Unchanged;
        public string Hash;
        public string Format;
        public int Width;
        public int Height;
        public int OriginalWidth;
        public int OriginalHeight;
        public int OriginX;
        public int OriginY;
        public long Bytes;
    }

    public static CaptureResult CaptureSmart(
        int pid,
        long windowId,
        string outPath,
        int maxDim,
        string format,
        int quality,
        double[] cropVals,
        string diffHash)
    {
        Bitmap raw = CaptureRawBitmap(pid, windowId, out int originX, out int originY, PixelFormat.Format24bppRgb);
        Bitmap cropped = null;
        Bitmap finalBmp = null;
        try
        {
            Bitmap src = raw;
            if (cropVals != null)
            {
                Rectangle r = ResolveCropRect(raw.Width, raw.Height, cropVals);
                cropped = raw.Clone(r, PixelFormat.Format24bppRgb);
                src = cropped;
                originX += r.X;
                originY += r.Y;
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
                    Unchanged = true,
                    Hash = currentHash,
                    Format = normFmt,
                    Width = outW,
                    Height = outH,
                    OriginalWidth = origW,
                    OriginalHeight = origH,
                    OriginX = originX,
                    OriginY = originY,
                    Bytes = 0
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
                Unchanged = false,
                Hash = currentHash,
                Format = normFmt,
                Width = outW,
                Height = outH,
                OriginalWidth = origW,
                OriginalHeight = origH,
                OriginX = originX,
                OriginY = originY,
                Bytes = fileBytes
            };
        }
        finally
        {
            finalBmp?.Dispose();
            cropped?.Dispose();
            raw?.Dispose();
        }
    }

    public sealed class OcrCapturePrep
    {
        public Bitmap Bitmap;
        public string Hash;
        public int FullWidth;
        public int FullHeight;
        public int CropX;
        public int CropY;
        public int CropW;
        public int CropH;
        public bool Cropped;
        public int OriginX;
        public int OriginY;
    }

    public static OcrCapturePrep PrepareOcrBitmap(int pid, long windowId, string imagePath, double[] cropVals)
    {
        int originX = 0, originY = 0;
        Bitmap raw = null;
        Bitmap target = null;
        try
        {
            // Fast path: desktop ROI capture copies ONLY the cropped region via CopyFromScreen!
            if (string.IsNullOrEmpty(imagePath) && pid <= 0 && windowId <= 0 && cropVals != null)
            {
                Rectangle vs = SystemInformation.VirtualScreen;
                originX = vs.Left;
                originY = vs.Top;
                int fullW = Math.Max(1, vs.Width > 0 ? vs.Width : GetSystemMetrics(SM_CXSCREEN));
                int fullH = Math.Max(1, vs.Height > 0 ? vs.Height : GetSystemMetrics(SM_CYSCREEN));
                Rectangle r = ResolveCropRect(fullW, fullH, cropVals);

                target = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppPArgb);
                try
                {
                    using Graphics g = Graphics.FromImage(target);
                    g.CopyFromScreen(originX + r.X, originY + r.Y, 0, 0, new Size(r.Width, r.Height), CopyPixelOperation.SourceCopy);
                }
                catch (System.ComponentModel.Win32Exception ex)
                {
                    target.Dispose();
                    target = null;
                    throw new Exception("Desktop screen capture failed (interactive Windows desktop session may be locked or RDP-disconnected): " + ex.Message, ex);
                }

                string roiHash = ComputeGridHash8x8(target);
                var roiPrep = new OcrCapturePrep
                {
                    Bitmap = target,
                    Hash = roiHash,
                    FullWidth = fullW,
                    FullHeight = fullH,
                    CropX = r.X,
                    CropY = r.Y,
                    CropW = r.Width,
                    CropH = r.Height,
                    Cropped = true,
                    OriginX = originX,
                    OriginY = originY
                };
                target = null;
                return roiPrep;
            }

            if (!string.IsNullOrEmpty(imagePath))
            {
                raw = new Bitmap(imagePath);
            }
            else
            {
                raw = CaptureRawBitmap(pid, windowId, out originX, out originY, PixelFormat.Format32bppPArgb);
            }

            int fullW2 = raw.Width;
            int fullH2 = raw.Height;
            int rx = 0, ry = 0, rw = fullW2, rh = fullH2;
            bool didCrop = false;
            target = raw;

            if (cropVals != null)
            {
                Rectangle r = ResolveCropRect(fullW2, fullH2, cropVals);
                rx = r.X;
                ry = r.Y;
                rw = r.Width;
                rh = r.Height;

                Bitmap croppedBmp = new Bitmap(rw, rh, PixelFormat.Format32bppPArgb);
                try
                {
                    using Graphics g = Graphics.FromImage(croppedBmp);
                    g.DrawImage(raw, new Rectangle(0, 0, rw, rh), r, GraphicsUnit.Pixel);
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
                Bitmap = target,
                Hash = hash,
                FullWidth = fullW2,
                FullHeight = fullH2,
                CropX = rx,
                CropY = ry,
                CropW = rw,
                CropH = rh,
                Cropped = didCrop,
                OriginX = originX,
                OriginY = originY
            };
            target = null;
            raw = null;
            return prep;
        }
        finally
        {
            target?.Dispose();
            if (raw != null && !ReferenceEquals(raw, target)) raw.Dispose();
        }
    }

    public static int[] PrepareImageForVision(string inputPath, string outPath, int maxDim, string format, int quality, double[] cropVals)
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
            if (cropVals != null)
            {
                Rectangle r = ResolveCropRect(fullW, fullH, cropVals);
                rx = r.X;
                ry = r.Y;
                cropped = raw.Clone(r, PixelFormat.Format24bppRgb);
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
            string fmt = string.IsNullOrEmpty(format) ? "jpeg" : format;
            int q = quality > 0 ? quality : 84;
            if (outW == origW && outH == origH)
            {
                SaveEncodedBitmap(src, outPath, fmt, q);
            }
            else
            {
                dst = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
                using (Graphics g = Graphics.FromImage(dst))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.SmoothingMode = SmoothingMode.HighQuality;
                    g.DrawImage(src, 0, 0, outW, outH);
                }
                SaveEncodedBitmap(dst, outPath, fmt, q);
            }
            return new[] { origW, origH, outW, outH, rx, ry, fullW, fullH };
        }
        finally
        {
            dst?.Dispose();
            cropped?.Dispose();
            raw?.Dispose();
        }
    }
}
