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
                    (topS[pos - 1], topS[pos]) = (topS[pos], topS[pos - 1]);
                    (topX[pos - 1], topX[pos]) = (topX[pos], topX[pos - 1]);
                    (topY[pos - 1], topY[pos]) = (topY[pos], topY[pos - 1]);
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
        public bool Found;
        public double Score;
        public double Threshold;
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public int Cx;
        public int Cy;
        public double Scale;
        public int ScreenWidth;
        public int ScreenHeight;
        public int OriginX;
        public int OriginY;
    }

    public static TemplateMatchResult MatchTemplate(int pid, long windowId, string screenPath, string templatePath, double threshold, double[] scales)
    {
        int originX = 0, originY = 0;
        Bitmap sBmp = null;
        try
        {
            sBmp = !string.IsNullOrEmpty(screenPath)
                ? new Bitmap(screenPath)
                : CaptureRawBitmap(pid, windowId, out originX, out originY, PixelFormat.Format32bppRgb);

            using var tOrig = new Bitmap(templatePath);
            byte[] sGray = ToGrayBgra32(sBmp, out int sw, out int sh);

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
                    byte[] tGray = ToGrayBgra32(tBmp, out _, out _);

                    int coarseStep = (tw >= 24 && th >= 24) ? 4 : 2;
                    int scanStride = coarseStep;
                    ComputeTemplateStats(tGray, tw, th, coarseStep, out double cMean, out double cNorm);
                    if (cNorm < 1e-6) continue;

                    const int maxC = 5;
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
                            return (ls, new int[maxC], new int[maxC]);
                        },
                        (rowIdx, _, local) =>
                        {
                            int y = rowIdx * scanStride;
                            for (int x = 0; x <= maxX; x += scanStride)
                            {
                                double scVal = EvalNcc(sGray, sw, tGray, tw, th, x, y, coarseStep, cMean, cNorm);
                                if (scVal > local.ls[maxC - 1])
                                {
                                    InsertCandidate(local.ls, local.Item2, local.Item3, maxC, nmsDistX, nmsDistY, scVal, x, y);
                                }
                            }
                            return local;
                        },
                        local =>
                        {
                            lock (mergeLock)
                            {
                                for (int i = 0; i < maxC; i++)
                                {
                                    if (local.ls[i] < -1.5) break;
                                    InsertCandidate(topS, topX, topY, maxC, nmsDistX, nmsDistY, local.ls[i], local.Item2[i], local.Item3[i]);
                                }
                            }
                        });

                    ComputeTemplateStats(tGray, tw, th, 1, out double fMean, out double fNorm);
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

            return new TemplateMatchResult
            {
                Found = bestScore >= threshold,
                Score = Math.Round(bestScore, 4),
                Threshold = Math.Round(threshold, 4),
                X = bestX,
                Y = bestY,
                Width = bestW,
                Height = bestH,
                Cx = bestX + bestW / 2,
                Cy = bestY + bestH / 2,
                Scale = Math.Round(bestScale, 2),
                ScreenWidth = sw,
                ScreenHeight = sh,
                OriginX = originX,
                OriginY = originY
            };
        }
        finally
        {
            sBmp?.Dispose();
        }
    }
}
