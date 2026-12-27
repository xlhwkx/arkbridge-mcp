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


internal static partial class Program
{
    private static Dictionary<string, object> HandleListWindows(Dictionary<string, JsonElement> map)
    {
        string appFilter = GetStringAny(map, "", "App");
        int pidFilter = GetIntAny(map, 0, "TargetPid", "Pid");
        bool onScreenOnly = GetBoolAny(map, true, "OnScreenOnly");

        var wins = NativeWin32.ListWindows(appFilter, pidFilter, onScreenOnly);
        var items = new List<Dictionary<string, object>>(wins.Count);
        foreach (var w in wins)
        {
            items.Add(new Dictionary<string, object>
            {
                ["pid"] = w.Pid,
                ["window_id"] = w.WindowId,
                ["app_name"] = w.AppName,
                ["title"] = w.Title,
                ["bounds"] = new Dictionary<string, object>
                {
                    ["x"] = w.X,
                    ["y"] = w.Y,
                    ["width"] = w.Width,
                    ["height"] = w.Height
                },
                ["visible"] = w.Visible,
                ["minimized"] = w.Minimized,
                ["on_screen"] = w.OnScreen
            });
        }

        var payload = new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["dllCached"] = true,
            ["count"] = items.Count,
            ["windows"] = items
        };
        if (items.Count == 0)
        {
            payload["warning"] = "No visible top-level windows detected (interactive Windows desktop session may be locked or RDP-disconnected).";
        }
        return payload;
    }

    private static Dictionary<string, object> HandleWindowRect(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        var info = NativeWin32.GetWindowRectInfo(pid, winId);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["pid"] = info.Pid,
            ["window_id"] = info.WindowId,
            ["x"] = info.X,
            ["y"] = info.Y,
            ["width"] = info.Width,
            ["height"] = info.Height,
            ["bounds"] = new Dictionary<string, object>
            {
                ["x"] = info.X,
                ["y"] = info.Y,
                ["width"] = info.Width,
                ["height"] = info.Height
            },
            ["visible"] = info.Visible,
            ["minimized"] = info.Minimized
        };
    }

    private static Dictionary<string, object> HandleScreenInfo()
    {
        return NativeWin32.GetScreenInfo();
    }

    private static Dictionary<string, object> HandleGetCursor()
    {
        var pt = NativeWin32.GetCursorPosition();
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["x"] = pt.X,
            ["y"] = pt.Y
        };
    }

    private static Dictionary<string, object> HandleCapture(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        string outPathArg = GetStringAny(map, "", "OutPath", "Path");
        if (string.IsNullOrWhiteSpace(outPathArg))
        {
            throw new Exception("Missing -OutPath for capture action");
        }
        string fullOut = Path.GetFullPath(outPathArg);
        string parentDir = Path.GetDirectoryName(fullOut);
        if (!string.IsNullOrEmpty(parentDir) && !Directory.Exists(parentDir))
        {
            Directory.CreateDirectory(parentDir);
        }

        int maxDim = GetIntAny(map, 0, "MaxDimension", "MaxDim");
        string fmt = GetStringAny(map, "png", "Format");
        int quality = GetIntAny(map, 78, "Quality");
        string prevHash = GetStringAny(map, "", "DiffHash", "PrevHash");
        bool skipIfUnchanged = GetBoolAny(map, !string.IsNullOrEmpty(prevHash), "SkipIfUnchanged");
        string effectiveDiffHash = skipIfUnchanged ? prevHash : "";
        double[] cropVals = ParseCropSpec(map);

        var cap = NativeWin32.CaptureSmart(pid, winId, fullOut, maxDim, fmt, quality, cropVals, effectiveDiffHash);
        double sx = cap.Width > 0 ? Math.Round((double)cap.OriginalWidth / cap.Width, 4) : 1.0;
        double sy = cap.Height > 0 ? Math.Round((double)cap.OriginalHeight / cap.Height, 4) : 1.0;

        if (cap.Unchanged)
        {
            return new Dictionary<string, object>
            {
                ["ok"] = true,
                ["engine"] = "native-dotnet",
                ["unchanged"] = true,
                ["path"] = fullOut,
                ["outPath"] = fullOut,
                ["hash"] = cap.Hash,
                ["diffHash"] = cap.Hash,
                ["format"] = cap.Format,
                ["bytes"] = 0L,
                ["width"] = cap.Width,
                ["height"] = cap.Height,
                ["originalWidth"] = cap.OriginalWidth,
                ["originalHeight"] = cap.OriginalHeight,
                ["originX"] = cap.OriginX,
                ["originY"] = cap.OriginY,
                ["scaleX"] = sx,
                ["scaleY"] = sy
            };
        }

        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["unchanged"] = false,
            ["path"] = fullOut,
            ["outPath"] = fullOut,
            ["format"] = cap.Format,
            ["hash"] = cap.Hash,
            ["diffHash"] = cap.Hash,
            ["bytes"] = cap.Bytes,
            ["width"] = cap.Width,
            ["height"] = cap.Height,
            ["originalWidth"] = cap.OriginalWidth,
            ["originalHeight"] = cap.OriginalHeight,
            ["originX"] = cap.OriginX,
            ["originY"] = cap.OriginY,
            ["scaleX"] = sx,
            ["scaleY"] = sy
        };
    }

    private static Dictionary<string, object> HandlePrepareImage(Dictionary<string, JsonElement> map)
    {
        string imgPath = GetStringAny(map, "", "ImagePath");
        string outPath = GetStringAny(map, "", "OutPath");
        if (string.IsNullOrWhiteSpace(imgPath)) throw new Exception("Missing -ImagePath for prepare-image action");
        if (string.IsNullOrWhiteSpace(outPath)) throw new Exception("Missing -OutPath for prepare-image action");

        string fullIn = Path.GetFullPath(imgPath);
        string fullOut = Path.GetFullPath(outPath);
        string parentDir = Path.GetDirectoryName(fullOut);
        if (!string.IsNullOrEmpty(parentDir) && !Directory.Exists(parentDir))
        {
            Directory.CreateDirectory(parentDir);
        }

        int maxDim = GetIntAny(map, 1280, "MaxDimension", "MaxDim");
        string fmt = GetStringAny(map, "jpeg", "Format");
        int quality = GetIntAny(map, 84, "Quality");
        double[] cropVals = ParseCropSpec(map);

        int[] dims = NativeWin32.PrepareImageForVision(fullIn, fullOut, maxDim, fmt, quality, cropVals);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["path"] = fullOut,
            ["outPath"] = fullOut,
            ["origW"] = dims[0],
            ["origH"] = dims[1],
            ["sentW"] = dims[2],
            ["sentH"] = dims[3],
            ["cropX"] = dims[4],
            ["cropY"] = dims[5],
            ["fullW"] = dims[6],
            ["fullH"] = dims[7]
        };
    }

    private static OcrEngine EnsureOcrEngine()
    {
        if (_ocrEngine != null) return _ocrEngine;
        lock (OcrInitLock)
        {
            if (_ocrEngine != null) return _ocrEngine;
            if (_ocrInitAttempted && _ocrEngine == null)
            {
                throw new Exception(_ocrInitError ?? "No Windows WinRT OCR language pack available on this machine.");
            }
            _ocrInitAttempted = true;
            try
            {
                OcrEngine engine = OcrEngine.TryCreateFromUserProfileLanguages();
                string userTag = engine?.RecognizerLanguage?.LanguageTag ?? "";
                // On English Windows systems, prefer zh-Hans-CN if installed so both Chinese + English text are recognized
                if (engine == null || !userTag.StartsWith("zh", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        var zhLang = new Language("zh-Hans-CN");
                        var zhEngine = OcrEngine.TryCreateFromLanguage(zhLang);
                        if (zhEngine != null) engine = zhEngine;
                    }
                    catch { }
                }
                if (engine == null)
                {
                    foreach (string tag in new[] { "zh-Hans-CN", "en-US" })
                    {
                        try
                        {
                            var lang = new Language(tag);
                            engine = OcrEngine.TryCreateFromLanguage(lang);
                            if (engine != null) break;
                        }
                        catch { }
                    }
                }
                if (engine == null)
                {
                    _ocrInitError = "No Windows WinRT OCR language pack available on this machine.";
                    throw new Exception(_ocrInitError);
                }
                _ocrEngine = engine;
                return _ocrEngine;
            }
            catch (Exception ex)
            {
                _ocrInitError = ex.Message;
                throw;
            }
        }
    }

    private static bool IsCjkChar(char c) => c >= '\u4e00' && c <= '\u9fff';

    private static unsafe SoftwareBitmap BitmapToSoftwareBitmapBgra8(Bitmap src, bool forceOpaqueAlpha, out double invScaleX, out double invScaleY)
    {
        invScaleX = 1.0;
        invScaleY = 1.0;
        int maxDim = 4096;
        try
        {
            int engineMax = (int)OcrEngine.MaxImageDimension;
            if (engineMax > 0) maxDim = engineMax;
        }
        catch { }

        Bitmap working = src;
        Bitmap resized = null;
        try
        {
            int w = src.Width;
            int h = src.Height;
            if (w > maxDim || h > maxDim)
            {
                double scale = Math.Min((double)maxDim / w, (double)maxDim / h);
                int sw = Math.Max(1, (int)Math.Floor(w * scale));
                int sh = Math.Max(1, (int)Math.Floor(h * scale));
                resized = new Bitmap(sw, sh, PixelFormat.Format32bppPArgb);
                using (var g = Graphics.FromImage(resized))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                    g.DrawImage(src, 0, 0, sw, sh);
                }
                working = resized;
                invScaleX = (double)w / sw;
                invScaleY = (double)h / sh;
            }

            int bw = working.Width;
            int bh = working.Height;
            var rect = new Rectangle(0, 0, bw, bh);
            BitmapData data = working.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
            try
            {
                int rowBytes = bw * 4;
                int stride = data.Stride;
                byte* srcBase = (byte*)data.Scan0;

                // Single-copy directly into SoftwareBitmap native buffer via IMemoryBufferByteAccess (zero intermediate byte[])
                var softBmp = new SoftwareBitmap(BitmapPixelFormat.Bgra8, bw, bh, BitmapAlphaMode.Premultiplied);
                try
                {
                    using (var buffer = softBmp.LockBuffer(BitmapBufferAccessMode.Write))
                    using (var reference = buffer.CreateReference())
                    {
                        var plane = buffer.GetPlaneDescription(0);
                        int dstStride = plane.Stride;
                        var byteAccess = (IMemoryBufferByteAccess)(object)reference;
                        byteAccess.GetBuffer(out byte* dstBase, out _);
                        dstBase += plane.StartIndex;

                        if (forceOpaqueAlpha)
                        {
                            for (int y = 0; y < bh; y++)
                            {
                                uint* sRow = (uint*)(srcBase + (y * stride));
                                uint* dRow = (uint*)(dstBase + (y * dstStride));
                                for (int x = 0; x < bw; x++)
                                {
                                    dRow[x] = sRow[x] | 0xFF000000u;
                                }
                            }
                        }
                        else
                        {
                            for (int y = 0; y < bh; y++)
                            {
                                byte* sRow = srcBase + (y * stride);
                                byte* dRow = dstBase + (y * dstStride);
                                Buffer.MemoryCopy(sRow, dRow, rowBytes, rowBytes);
                            }
                        }
                    }
                    return softBmp;
                }
                catch
                {
                    softBmp.Dispose();
                    // Fallback to CryptographicBuffer path if COM cast unavailable
                    byte[] pixels = new byte[rowBytes * bh];
                    fixed (byte* dstBase = pixels)
                    {
                        for (int y = 0; y < bh; y++)
                        {
                            uint* sRow = (uint*)(srcBase + (y * stride));
                            uint* dRow = (uint*)(dstBase + (y * rowBytes));
                            if (forceOpaqueAlpha)
                            {
                                for (int x = 0; x < bw; x++) dRow[x] = sRow[x] | 0xFF000000u;
                            }
                            else
                            {
                                Buffer.MemoryCopy(sRow, dRow, rowBytes, rowBytes);
                            }
                        }
                    }
                    var ibuf = CryptographicBuffer.CreateFromByteArray(pixels);
                    return SoftwareBitmap.CreateCopyFromBuffer(ibuf, BitmapPixelFormat.Bgra8, bw, bh, BitmapAlphaMode.Premultiplied);
                }
            }
            finally
            {
                working.UnlockBits(data);
            }
        }
        finally
        {
            resized?.Dispose();
        }
    }

    [ComImport]
    [Guid("5B0D3235-4DBA-4D44-865E-8F1D0E4FD04D")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private unsafe interface IMemoryBufferByteAccess
    {
        void GetBuffer(out byte* buffer, out uint capacity);
    }

    private static Dictionary<string, object> HandleOcr(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        string imgPathArg = GetStringAny(map, "", "ImagePath");
        string fullImgPath = !string.IsNullOrWhiteSpace(imgPathArg) ? Path.GetFullPath(imgPathArg) : "";
        string queryArg = GetStringAny(map, "", "Query");
        bool caseSensitive = GetBoolAny(map, false, "CaseSensitive");
        int maxMatches = GetIntAny(map, 0, "MaxMatches");
        bool noCache = GetBoolAny(map, false, "NoCache");
        double[] cropVals = ParseCropSpec(map);

        NativeWin32.OcrCapturePrep prep = null;
        SoftwareBitmap softBmp = null;
        try
        {
            prep = NativeWin32.PrepareOcrBitmap(pid, winId, fullImgPath, cropVals);
            string cropKey = prep.Cropped ? $"{prep.CropX},{prep.CropY},{prep.CropW},{prep.CropH}" : "full";
            string scaleKey = $"{prep.FullWidth}x{prep.FullHeight}:{prep.CropW}x{prep.CropH}";
            string targetKey = !string.IsNullOrEmpty(fullImgPath) ? $"file:{fullImgPath}" : $"live:{pid}:{winId}";
            string cacheKey = $"{targetKey}|{cropKey}|{scaleKey}";

            DateTime now = DateTime.UtcNow;
            double ageMs = (now - _lastOcrCache.Ts).TotalMilliseconds;
            List<CachedOcrLine> parsedLines;
            bool cacheHit = false;

            if (!noCache &&
                _lastOcrCache.Lines != null &&
                _lastOcrCache.Key == cacheKey &&
                _lastOcrCache.Hash == prep.Hash &&
                ageMs >= 0 &&
                ageMs <= 5000.0)
            {
                parsedLines = _lastOcrCache.Lines;
                cacheHit = true;
            }
            else
            {
                OcrEngine engine = EnsureOcrEngine();
                bool forceOpaque = string.IsNullOrEmpty(fullImgPath);
                softBmp = BitmapToSoftwareBitmapBgra8(prep.Bitmap, forceOpaque, out double invScaleX, out double invScaleY);
                OcrResult ocrResult = engine.RecognizeAsync(softBmp).AsTask().GetAwaiter().GetResult();

                double offX = prep.CropX;
                double offY = prep.CropY;
                parsedLines = new List<CachedOcrLine>(ocrResult.Lines.Count);

                foreach (var line in ocrResult.Lines)
                {
                    double minX = double.PositiveInfinity;
                    double minY = double.PositiveInfinity;
                    double maxX = 0.0;
                    double maxY = 0.0;
                    var wordSpans = new List<OcrWordSpan>(line.Words.Count);
                    var wordsOut = new List<Dictionary<string, object>>(line.Words.Count);
                    var sb = new StringBuilder();
                    string prevWordText = "";

                    foreach (var w in line.Words)
                    {
                        var r = w.BoundingRect;
                        double rx = (r.X * invScaleX) + offX;
                        double ry = (r.Y * invScaleY) + offY;
                        double rw = r.Width * invScaleX;
                        double rh = r.Height * invScaleY;
                        if (rx < minX) minX = rx;
                        if (ry < minY) minY = ry;
                        if (rx + rw > maxX) maxX = rx + rw;
                        if (ry + rh > maxY) maxY = ry + rh;

                        string wt = w.Text ?? "";
                        if (sb.Length > 0 && prevWordText.Length > 0 && wt.Length > 0)
                        {
                            bool prevIsCjk = IsCjkChar(prevWordText[prevWordText.Length - 1]);
                            bool currIsCjk = IsCjkChar(wt[0]);
                            if (!(prevIsCjk && currIsCjk))
                            {
                                sb.Append(' ');
                            }
                        }
                        else if (sb.Length > 0)
                        {
                            sb.Append(' ');
                        }

                        int sIdx = sb.Length;
                        sb.Append(wt);
                        int eIdx = sb.Length;

                        wordSpans.Add(new OcrWordSpan
                        {
                            Start = sIdx,
                            End = eIdx,
                            Text = wt,
                            X = rx,
                            Y = ry,
                            W = rw,
                            H = rh
                        });
                        wordsOut.Add(new Dictionary<string, object>
                        {
                            ["text"] = wt,
                            ["x"] = (int)Math.Round(rx),
                            ["y"] = (int)Math.Round(ry),
                            ["width"] = (int)Math.Round(rw),
                            ["height"] = (int)Math.Round(rh),
                            ["cx"] = (int)Math.Round(rx + rw / 2.0),
                            ["cy"] = (int)Math.Round(ry + rh / 2.0)
                        });
                        prevWordText = wt;
                    }

                    if (double.IsPositiveInfinity(minX)) continue;
                    int xVal = (int)Math.Round(minX);
                    int yVal = (int)Math.Round(minY);
                    int wVal = (int)Math.Round(maxX - minX);
                    int hVal = (int)Math.Round(maxY - minY);
                    int cx = (int)Math.Round(minX + (maxX - minX) / 2.0);
                    int cy = (int)Math.Round(minY + (maxY - minY) / 2.0);
                    string compactText = sb.Length > 0 ? sb.ToString() : (line.Text ?? "");

                    var item = new Dictionary<string, object>
                    {
                        ["text"] = compactText,
                        ["x"] = xVal,
                        ["y"] = yVal,
                        ["width"] = wVal,
                        ["height"] = hVal,
                        ["cx"] = cx,
                        ["cy"] = cy,
                        ["words"] = wordsOut
                    };

                    parsedLines.Add(new CachedOcrLine
                    {
                        Item = item,
                        CompactText = compactText,
                        RawText = line.Text ?? "",
                        WordSpans = wordSpans
                    });
                }

                _lastOcrCache = new OcrCacheEntry
                {
                    Key = cacheKey,
                    Hash = prep.Hash,
                    Ts = DateTime.UtcNow,
                    Lines = parsedLines
                };
            }

            var terms = new List<string>();
            if (!string.IsNullOrEmpty(queryArg))
            {
                foreach (string rawTerm in queryArg.Split('|'))
                {
                    string trimmed = rawTerm.Trim();
                    if (trimmed.Length > 0) terms.Add(trimmed);
                }
            }

            var comparison = caseSensitive ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;
            var linesOut = new List<Dictionary<string, object>>(parsedLines.Count);
            var matchesOut = new List<Dictionary<string, object>>();

            foreach (var entry in parsedLines)
            {
                linesOut.Add(entry.Item);

                if (terms.Count > 0 && (maxMatches <= 0 || matchesOut.Count < maxMatches))
                {
                    Dictionary<string, object> matchedItem = null;
                    foreach (string t in terms)
                    {
                        int hitIdx = entry.CompactText.IndexOf(t, comparison);
                        if (hitIdx >= 0)
                        {
                            int hitEnd = hitIdx + t.Length;
                            double mMinX = double.PositiveInfinity;
                            double mMinY = double.PositiveInfinity;
                            double mMaxX = 0.0;
                            double mMaxY = 0.0;
                            foreach (var sp in entry.WordSpans)
                            {
                                if (sp.End > hitIdx && sp.Start < hitEnd)
                                {
                                    if (sp.X < mMinX) mMinX = sp.X;
                                    if (sp.Y < mMinY) mMinY = sp.Y;
                                    if (sp.X + sp.W > mMaxX) mMaxX = sp.X + sp.W;
                                    if (sp.Y + sp.H > mMaxY) mMaxY = sp.Y + sp.H;
                                }
                            }
                            if (!double.IsPositiveInfinity(mMinX))
                            {
                                matchedItem = new Dictionary<string, object>
                                {
                                    ["text"] = entry.CompactText,
                                    ["matchedTerm"] = t,
                                    ["lineText"] = entry.CompactText,
                                    ["x"] = (int)Math.Round(mMinX),
                                    ["y"] = (int)Math.Round(mMinY),
                                    ["width"] = (int)Math.Round(mMaxX - mMinX),
                                    ["height"] = (int)Math.Round(mMaxY - mMinY),
                                    ["cx"] = (int)Math.Round(mMinX + (mMaxX - mMinX) / 2.0),
                                    ["cy"] = (int)Math.Round(mMinY + (mMaxY - mMinY) / 2.0)
                                };
                            }
                            else
                            {
                                matchedItem = new Dictionary<string, object>
                                {
                                    ["text"] = entry.CompactText,
                                    ["matchedTerm"] = t,
                                    ["lineText"] = entry.CompactText,
                                    ["x"] = entry.Item["x"],
                                    ["y"] = entry.Item["y"],
                                    ["width"] = entry.Item["width"],
                                    ["height"] = entry.Item["height"],
                                    ["cx"] = entry.Item["cx"],
                                    ["cy"] = entry.Item["cy"]
                                };
                            }
                            break;
                        }
                        if (entry.RawText.IndexOf(t, comparison) >= 0)
                        {
                            matchedItem = new Dictionary<string, object>
                            {
                                ["text"] = entry.CompactText,
                                ["matchedTerm"] = t,
                                ["lineText"] = entry.CompactText,
                                ["x"] = entry.Item["x"],
                                ["y"] = entry.Item["y"],
                                ["width"] = entry.Item["width"],
                                ["height"] = entry.Item["height"],
                                ["cx"] = entry.Item["cx"],
                                ["cy"] = entry.Item["cy"]
                            };
                            break;
                        }
                    }

                    if (matchedItem != null)
                    {
                        matchesOut.Add(matchedItem);
                    }
                }
            }

            int maxLines = (terms.Count > 0 && matchesOut.Count > 0) ? 40 : 80;
            var selectedLines = linesOut.Count > maxLines ? linesOut.GetRange(0, maxLines) : linesOut;

            var res = new Dictionary<string, object>
            {
                ["ok"] = true,
                ["engine"] = "native-dotnet",
                ["backend"] = "win32-worker-ocr",
                ["dllCached"] = true,
                ["cacheHit"] = cacheHit,
                ["width"] = prep.FullWidth,
                ["height"] = prep.FullHeight,
                ["originX"] = prep.OriginX,
                ["originY"] = prep.OriginY,
                ["scaleX"] = 1.0,
                ["scaleY"] = 1.0,
                ["lineCount"] = linesOut.Count,
                ["query"] = queryArg,
                ["matches"] = matchesOut,
                ["lines"] = selectedLines
            };
            if (prep.Cropped)
            {
                res["cropApplied"] = new Dictionary<string, object>
                {
                    ["x"] = prep.CropX,
                    ["y"] = prep.CropY,
                    ["width"] = prep.CropW,
                    ["height"] = prep.CropH
                };
            }
            return res;
        }
        finally
        {
            softBmp?.Dispose();
            prep?.Bitmap?.Dispose();
        }
    }

    private static Dictionary<string, object> HandleTemplateMatch(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        string imgPath = GetStringAny(map, "", "ImagePath");
        string tplPathArg = GetStringAny(map, "", "TemplatePath");
        if (string.IsNullOrWhiteSpace(tplPathArg))
        {
            throw new Exception("Missing -TemplatePath for template-match action");
        }
        string fullTpl = Path.GetFullPath(tplPathArg);
        double threshold = GetDoubleAny(map, 0.80, "Threshold");
        string scalesStr = GetStringAny(map, "1.0", "Scales");

        var scaleList = new List<double>();
        foreach (string part in scalesStr.Split(','))
        {
            string trimmed = part.Trim();
            if (trimmed.Length == 0) continue;
            if (double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out double v) && v > 0.05 && v <= 5.0)
            {
                scaleList.Add(v);
            }
        }
        if (scaleList.Count == 0)
        {
            throw new Exception("No valid scale factors (expected positive numbers in 0.05..5.0, e.g. '1.0' or '0.8,1.0,1.2').");
        }

        var res = NativeWin32.MatchTemplate(pid, winId, imgPath, fullTpl, threshold, scaleList.ToArray());
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-worker-template-match",
            ["found"] = res.Found,
            ["score"] = res.Score,
            ["threshold"] = res.Threshold,
            ["x"] = res.X,
            ["y"] = res.Y,
            ["width"] = res.Width,
            ["height"] = res.Height,
            ["cx"] = res.Cx,
            ["cy"] = res.Cy,
            ["scale"] = res.Scale,
            ["screenWidth"] = res.ScreenWidth,
            ["screenHeight"] = res.ScreenHeight,
            ["originX"] = res.OriginX,
            ["originY"] = res.OriginY
        };
    }

    private static Dictionary<string, object> HandleWakeLock(Dictionary<string, JsonElement> map)
    {
        bool enable = GetBoolAny(map, true, "Enable");
        uint prev = NativeWin32.SetWakeLock(enable);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["enabled"] = enable,
            ["prevState"] = prev
        };
    }

    private static Dictionary<string, object> HandleBringToFront(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        long hwnd = NativeWin32.BringToFront(pid, winId);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["pid"] = pid,
            ["window_id"] = hwnd
        };
    }

    private static Dictionary<string, object> HandleClick(Dictionary<string, JsonElement> map)
    {
        EmergencyStopMonitor.ThrowIfStopped();
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        double x = GetDoubleAny(map, 0, "X");
        double y = GetDoubleAny(map, 0, "Y");
        string btn = GetStringAny(map, "left", "Button");
        int count = GetIntAny(map, 1, "Count");
        int[] pos = NativeWin32.Click(pid, winId, x, y, btn, count);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["screenX"] = pos[0],
            ["screenY"] = pos[1],
            ["button"] = btn,
            ["count"] = count
        };
    }

    private static Dictionary<string, object> HandleMouseMove(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        double x = GetDoubleAny(map, 0, "X");
        double y = GetDoubleAny(map, 0, "Y");
        int[] pos = NativeWin32.MouseMove(pid, winId, x, y);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["screenX"] = pos[0],
            ["screenY"] = pos[1]
        };
    }

    private static Dictionary<string, object> HandleDrag(Dictionary<string, JsonElement> map)
    {
        EmergencyStopMonitor.ThrowIfStopped();
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        double x = GetDoubleAny(map, 0, "X", "FromX");
        double y = GetDoubleAny(map, 0, "Y", "FromY");
        double toX = GetDoubleAny(map, 0, "ToX");
        double toY = GetDoubleAny(map, 0, "ToY");
        string btn = GetStringAny(map, "left", "Button");
        int dur = GetIntAny(map, 500, "DurationMs");
        int steps = GetIntAny(map, 20, "Steps");
        int[] pos = NativeWin32.Drag(pid, winId, x, y, toX, toY, btn, dur, steps);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["fromScreenX"] = pos[0],
            ["fromScreenY"] = pos[1],
            ["toScreenX"] = pos[2],
            ["toScreenY"] = pos[3],
            ["button"] = btn,
            ["durationMs"] = dur,
            ["steps"] = steps
        };
    }

    private static Dictionary<string, object> HandleTypeText(Dictionary<string, JsonElement> map)
    {
        EmergencyStopMonitor.ThrowIfStopped();
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        bool hasPt = GetBoolAny(map, false, "HasPoint");
        double x = GetDoubleAny(map, 0, "X");
        double y = GetDoubleAny(map, 0, "Y");
        string txtB64 = GetStringAny(map, "", "TextB64");
        string text = !string.IsNullOrEmpty(txtB64)
            ? Encoding.UTF8.GetString(Convert.FromBase64String(txtB64))
            : GetStringAny(map, "", "Text");
        int charsTyped = NativeWin32.TypeText(pid, winId, hasPt, x, y, text);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["charsTyped"] = charsTyped
        };
    }

    private static Dictionary<string, object> HandleHotkey(Dictionary<string, JsonElement> map)
    {
        EmergencyStopMonitor.ThrowIfStopped();
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        string keysB64 = GetStringAny(map, "", "KeysB64");
        string[] sentKeys;

        if (!string.IsNullOrEmpty(keysB64))
        {
            string decodedJson = Encoding.UTF8.GetString(Convert.FromBase64String(keysB64));
            var list = JsonSerializer.Deserialize<string[]>(decodedJson) ?? Array.Empty<string>();
            sentKeys = NativeWin32.SendHotkeyArray(pid, winId, list);
        }
        else if (TryGetAny(map, out var keysEl, "Keys") && keysEl.ValueKind == JsonValueKind.Array)
        {
            var list = new List<string>();
            foreach (var item in keysEl.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.String) list.Add(item.GetString() ?? "");
            }
            sentKeys = NativeWin32.SendHotkeyArray(pid, winId, list.ToArray());
        }
        else
        {
            string keysCsv = GetStringAny(map, "", "Keys");
            sentKeys = NativeWin32.SendHotkey(pid, winId, keysCsv);
        }

        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["keys"] = sentKeys
        };
    }

    private static Dictionary<string, object> HandleScroll(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        bool hasPt = GetBoolAny(map, false, "HasPoint");
        double x = GetDoubleAny(map, 0, "X");
        double y = GetDoubleAny(map, 0, "Y");
        string dir = GetStringAny(map, "down", "Direction");
        int amount = GetIntAny(map, 3, "Amount");
        string by = GetStringAny(map, "line", "By");

        int[] res = NativeWin32.Scroll(pid, winId, hasPt, x, y, dir, amount, by);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["direction"] = dir,
            ["amount"] = amount,
            ["by"] = by,
            ["steps"] = res[2],
            ["screenX"] = res[0],
            ["screenY"] = res[1]
        };
    }

    private static Dictionary<string, object> HandleClipboardRead(Dictionary<string, JsonElement> map)
    {
        bool incText = GetBoolAny(map, true, "IncludeText");
        var clip = NativeWin32.ClipboardRead(incText);
        var payload = new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["has_text"] = clip["has_text"],
            ["has_image"] = clip["has_image"],
            ["has_files"] = clip["has_files"]
        };
        if (clip.TryGetValue("text", out var txt)) payload["text"] = txt;
        if (clip.TryGetValue("files", out var files)) payload["files"] = files;
        return payload;
    }

    private static Dictionary<string, object> HandleClipboardWrite(Dictionary<string, JsonElement> map)
    {
        string txtB64 = GetStringAny(map, "", "TextB64");
        string decodedText = !string.IsNullOrEmpty(txtB64)
            ? Encoding.UTF8.GetString(Convert.FromBase64String(txtB64))
            : GetStringAny(map, "", "Text");
        string imgPath = GetStringAny(map, "", "ImagePath");
        string filePath = GetStringAny(map, "", "FilePath");

        string kind = NativeWin32.ClipboardWrite(decodedText, imgPath, filePath);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "win32-native-fallback",
            ["written"] = kind,
            ["textLength"] = decodedText.Length
        };
    }

    private static Dictionary<string, object> HandleListPorts(Dictionary<string, JsonElement> map)
    {
        HashSet<int> filterPorts = null;
        if (TryGetAny(map, out var portsEl, "Ports"))
        {
            if (portsEl.ValueKind == JsonValueKind.Array)
            {
                filterPorts = new HashSet<int>();
                foreach (var item in portsEl.EnumerateArray())
                {
                    if (item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out int p) && p > 0)
                    {
                        filterPorts.Add(p);
                    }
                    else if (item.ValueKind == JsonValueKind.String && int.TryParse(item.GetString(), out int ps) && ps > 0)
                    {
                        filterPorts.Add(ps);
                    }
                }
                if (filterPorts.Count == 0) filterPorts = null;
            }
            else if (portsEl.ValueKind == JsonValueKind.String)
            {
                string raw = portsEl.GetString() ?? "";
                var set = new HashSet<int>();
                foreach (string part in raw.Split(','))
                {
                    if (int.TryParse(part.Trim(), out int p) && p > 0) set.Add(p);
                }
                if (set.Count > 0) filterPorts = set;
            }
        }

        var ports = NativeWin32.ListListeningTcpPorts(filterPorts);
        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["count"] = ports.Count,
            ["ports"] = ports
        };
    }

    private static Dictionary<string, object> HandleUiTree(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        int maxDepth = GetIntAny(map, 5, "MaxDepth");
        int maxNodes = GetIntAny(map, 120, "MaxNodes");
        string filterText = GetStringAny(map, "", "FilterText", "Query");
        string controlType = GetStringAny(map, "", "ControlType");
        bool includeOffscreen = GetBoolAny(map, false, "IncludeOffscreen");
        return NativeUia.GetUiTree(pid, winId, maxDepth, maxNodes, filterText, controlType, includeOffscreen);
    }

    private static Dictionary<string, object> HandleUiInvoke(Dictionary<string, JsonElement> map)
    {
        int pid = GetIntAny(map, 0, "TargetPid", "Pid");
        long winId = GetLongAny(map, 0, "WindowId", "Window_Id");
        string automationId = GetStringAny(map, "", "AutomationId", "Automation_Id");
        string name = GetStringAny(map, "", "Name");
        string controlType = GetStringAny(map, "", "ControlType");
        int matchIndex = GetIntAny(map, 0, "Index", "MatchIndex");
        string operation = GetStringAny(map, "invoke", "Operation");
        string valueText = GetStringAny(map, "", "Value", "Text");
        bool highlightBefore = GetBoolAny(map, true, "HighlightBefore", "Highlight");
        return NativeUia.InvokeUiElement(pid, winId, automationId, name, controlType, matchIndex, operation, valueText, highlightBefore);
    }

    private static Dictionary<string, object> HandleAnnotate(Dictionary<string, JsonElement> map)
    {
        bool clearOnly = GetBoolAny(map, false, "ClearOnly");
        if (clearOnly)
        {
            return SkydiveOverlay.Clear();
        }
        int durationMs = GetIntAny(map, 4000, "DurationMs");
        bool clearExisting = GetBoolAny(map, true, "ClearExisting");
        var items = new List<OverlayItem>();

        if (TryGetAny(map, out var itemsEl, "Items") && itemsEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var itemEl in itemsEl.EnumerateArray())
            {
                if (itemEl.ValueKind != JsonValueKind.Object) continue;
                var sub = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
                foreach (var p in itemEl.EnumerateObject()) sub[p.Name] = p.Value;
                items.Add(new OverlayItem
                {
                    Kind = GetStringAny(sub, "box", "Kind", "Type"),
                    X = GetIntAny(sub, 0, "X"),
                    Y = GetIntAny(sub, 0, "Y"),
                    W = GetIntAny(sub, 80, "W", "Width"),
                    H = GetIntAny(sub, 36, "H", "Height"),
                    X2 = GetIntAny(sub, 0, "X2", "ToX"),
                    Y2 = GetIntAny(sub, 0, "Y2", "ToY"),
                    Label = GetStringAny(sub, "", "Label", "Text"),
                    ColorHex = GetStringAny(sub, "#00E5FF", "Color", "ColorHex")
                });
            }
        }
        else if (TryGetAny(map, out _, "X") || TryGetAny(map, out _, "Y"))
        {
            items.Add(new OverlayItem
            {
                Kind = GetStringAny(map, "box", "Kind", "Type"),
                X = GetIntAny(map, 0, "X"),
                Y = GetIntAny(map, 0, "Y"),
                W = GetIntAny(map, 80, "W", "Width"),
                H = GetIntAny(map, 36, "H", "Height"),
                X2 = GetIntAny(map, 0, "X2", "ToX"),
                Y2 = GetIntAny(map, 0, "Y2", "ToY"),
                Label = GetStringAny(map, "", "Label", "Text"),
                ColorHex = GetStringAny(map, "#00E5FF", "Color", "ColorHex")
            });
        }

        if (items.Count == 0)
        {
            return SkydiveOverlay.Clear();
        }
        return SkydiveOverlay.Annotate(items, durationMs, clearExisting);
    }

    private static Dictionary<string, object> HandleEmergencyStopReset()
    {
        EmergencyStopMonitor.Reset();
        return EmergencyStopMonitor.GetStatus();
    }

    private static Dictionary<string, object> HandleEmergencyStopTrigger()
    {
        EmergencyStopMonitor.TriggerManual();
        return EmergencyStopMonitor.GetStatus();
    }
}
