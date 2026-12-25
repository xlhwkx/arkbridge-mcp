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

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOpts = new JsonSerializerOptions
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false
    };

    private static readonly object OcrInitLock = new object();
    private static OcrEngine _ocrEngine;
    private static bool _ocrInitAttempted;
    private static string _ocrInitError;

    private sealed class OcrWordSpan
    {
        public int Start;
        public int End;
        public string Text;
        public double X;
        public double Y;
        public double W;
        public double H;
    }

    private sealed class CachedOcrLine
    {
        public Dictionary<string, object> Item;
        public string CompactText;
        public string RawText;
        public List<OcrWordSpan> WordSpans;
    }

    private sealed class OcrCacheEntry
    {
        public string Key = "";
        public string Hash = "";
        public DateTime Ts = DateTime.MinValue;
        public List<CachedOcrLine> Lines;
    }

    private static OcrCacheEntry _lastOcrCache = new OcrCacheEntry();

    [STAThread]
    private static int Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);

        NativeWin32.EnableDpiAwareness();

        // Emit ready banner immediately so caller startup latency is minimal (<30ms)
        WriteJsonLine(new Dictionary<string, object>
        {
            ["ready"] = true,
            ["engine"] = "native-dotnet",
            ["backend"] = "native-dotnet",
            ["pid"] = Environment.ProcessId,
            ["dllCached"] = true
        });

        // Pre-warm WinRT OcrEngine + native recognition pipeline asynchronously right after signaling ready
        Task.Run(() =>
        {
            try
            {
                var eng = EnsureOcrEngine();
                using var tiny = new SoftwareBitmap(BitmapPixelFormat.Bgra8, 32, 32, BitmapAlphaMode.Premultiplied);
                eng.RecognizeAsync(tiny).AsTask().GetAwaiter().GetResult();
            }
            catch { }
        });

        while (true)
        {
            string line;
            try
            {
                line = Console.In.ReadLine();
            }
            catch
            {
                break;
            }
            if (line == null) break;
            if (string.IsNullOrWhiteSpace(line)) continue;

            object reqId = null;
            try
            {
                using var doc = JsonDocument.Parse(line);
                if (doc.RootElement.ValueKind != JsonValueKind.Object)
                {
                    WriteError(null, "Request frame must be a JSON object");
                    continue;
                }

                var map = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
                foreach (var prop in doc.RootElement.EnumerateObject())
                {
                    map[prop.Name] = prop.Value;
                }

                reqId = ExtractId(map);
                string action = GetString(map, "Action", "").Trim().ToLowerInvariant();

                if (action == "ping")
                {
                    WriteOk(reqId, new Dictionary<string, object> { ["pong"] = true, ["engine"] = "native-dotnet" });
                    continue;
                }
                if (action == "quit")
                {
                    WriteOk(reqId, new Dictionary<string, object> { ["bye"] = true });
                    break;
                }

                object result = DispatchAction(action, map);
                WriteOk(reqId, result);
            }
            catch (Exception ex)
            {
                WriteError(reqId, ex.Message);
            }
        }

        return 0;
    }

    private static object ExtractId(Dictionary<string, JsonElement> map)
    {
        if (!map.TryGetValue("id", out var el)) return null;
        return el.ValueKind switch
        {
            JsonValueKind.Number => el.TryGetInt64(out long l) ? l : el.GetDouble(),
            JsonValueKind.String => el.GetString(),
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null
        };
    }

    private static void WriteOk(object id, object result)
    {
        WriteJsonLine(new Dictionary<string, object>
        {
            ["id"] = id,
            ["ok"] = true,
            ["result"] = result
        });
    }

    private static void WriteError(object id, string error)
    {
        WriteJsonLine(new Dictionary<string, object>
        {
            ["id"] = id,
            ["ok"] = false,
            ["error"] = error ?? "Unknown worker error"
        });
    }

    private static void WriteJsonLine(object obj)
    {
        string json = JsonSerializer.Serialize(obj, JsonOpts);
        Console.Out.WriteLine(json);
        Console.Out.Flush();
    }

    // ---- Flexible Case-Insensitive Property Readers ----
    private static bool TryGetAny(Dictionary<string, JsonElement> map, out JsonElement el, params string[] keys)
    {
        foreach (string k in keys)
        {
            if (map.TryGetValue(k, out el) && el.ValueKind != JsonValueKind.Null && el.ValueKind != JsonValueKind.Undefined)
            {
                return true;
            }
        }
        el = default;
        return false;
    }

    private static string GetString(Dictionary<string, JsonElement> map, string key, string fallback = "")
        => GetStringAny(map, fallback, key);

    private static string GetStringAny(Dictionary<string, JsonElement> map, string fallback, params string[] keys)
    {
        if (!TryGetAny(map, out var el, keys)) return fallback;
        return el.ValueKind switch
        {
            JsonValueKind.String => el.GetString() ?? fallback,
            JsonValueKind.Number => el.GetRawText(),
            JsonValueKind.True => "true",
            JsonValueKind.False => "false",
            _ => el.GetRawText()
        };
    }

    private static int GetIntAny(Dictionary<string, JsonElement> map, int fallback, params string[] keys)
    {
        if (!TryGetAny(map, out var el, keys)) return fallback;
        if (el.ValueKind == JsonValueKind.Number)
        {
            if (el.TryGetInt32(out int v)) return v;
            if (el.TryGetDouble(out double d) && !double.IsNaN(d) && !double.IsInfinity(d)) return (int)Math.Round(d);
        }
        else if (el.ValueKind == JsonValueKind.True) return 1;
        else if (el.ValueKind == JsonValueKind.False) return 0;
        else if (el.ValueKind == JsonValueKind.String)
        {
            string s = el.GetString()?.Trim() ?? "";
            if (int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out int v)) return v;
            if (double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out double d) && !double.IsNaN(d) && !double.IsInfinity(d)) return (int)Math.Round(d);
            if (bool.TryParse(s, out bool b)) return b ? 1 : 0;
        }
        return fallback;
    }

    private static long GetLongAny(Dictionary<string, JsonElement> map, long fallback, params string[] keys)
    {
        if (!TryGetAny(map, out var el, keys)) return fallback;
        if (el.ValueKind == JsonValueKind.Number)
        {
            if (el.TryGetInt64(out long v)) return v;
            if (el.TryGetDouble(out double d) && !double.IsNaN(d) && !double.IsInfinity(d)) return (long)Math.Round(d);
        }
        else if (el.ValueKind == JsonValueKind.String)
        {
            string s = el.GetString()?.Trim() ?? "";
            if (long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out long v)) return v;
        }
        return fallback;
    }

    private static double GetDoubleAny(Dictionary<string, JsonElement> map, double fallback, params string[] keys)
    {
        if (!TryGetAny(map, out var el, keys)) return fallback;
        if (el.ValueKind == JsonValueKind.Number && el.TryGetDouble(out double v) && !double.IsNaN(v) && !double.IsInfinity(v))
        {
            return v;
        }
        if (el.ValueKind == JsonValueKind.String)
        {
            string s = el.GetString()?.Trim() ?? "";
            if (double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out double sv) && !double.IsNaN(sv) && !double.IsInfinity(sv))
            {
                return sv;
            }
        }
        return fallback;
    }

    private static bool GetBoolAny(Dictionary<string, JsonElement> map, bool fallback, params string[] keys)
    {
        if (!TryGetAny(map, out var el, keys)) return fallback;
        return el.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Number => el.TryGetDouble(out double d) && Math.Abs(d) > 1e-9,
            JsonValueKind.String => ParseBoolString(el.GetString(), fallback),
            _ => fallback
        };
    }

    private static bool ParseBoolString(string raw, bool fallback)
    {
        string s = (raw ?? "").Trim().ToLowerInvariant();
        if (s == "1" || s == "true" || s == "yes") return true;
        if (s == "0" || s == "false" || s == "no") return false;
        return fallback;
    }

    private static double[] ParseCropSpec(Dictionary<string, JsonElement> map)
    {
        if (TryGetAny(map, out var cropEl, "Crop"))
        {
            if (cropEl.ValueKind == JsonValueKind.Object)
            {
                var parsed = ParseCropObject(cropEl);
                if (parsed != null) return parsed;
            }
            else if (cropEl.ValueKind == JsonValueKind.String)
            {
                string trimmed = (cropEl.GetString() ?? "").Trim();
                if (trimmed.StartsWith("{"))
                {
                    try
                    {
                        using var subDoc = JsonDocument.Parse(trimmed);
                        var parsed = ParseCropObject(subDoc.RootElement);
                        if (parsed != null) return parsed;
                    }
                    catch { }
                }
                else if (trimmed.Length > 0)
                {
                    string[] parts = trimmed.Split(',');
                    if (parts.Length == 4)
                    {
                        double[] vals = new double[4];
                        bool ok = true;
                        for (int i = 0; i < 4; i++)
                        {
                            if (!double.TryParse(parts[i].Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out vals[i]) ||
                                double.IsNaN(vals[i]) || double.IsInfinity(vals[i]))
                            {
                                ok = false;
                                break;
                            }
                        }
                        if (ok && vals[0] >= 0 && vals[1] >= 0 && vals[2] > 0 && vals[3] > 0)
                        {
                            return vals;
                        }
                    }
                }
            }
        }

        double cx = GetDoubleAny(map, -1, "CropX");
        double cy = GetDoubleAny(map, -1, "CropY");
        double cw = GetDoubleAny(map, 0, "CropW");
        double ch = GetDoubleAny(map, 0, "CropH");
        if (cw > 0 && ch > 0 && cx >= 0 && cy >= 0)
        {
            return new[] { cx, cy, cw, ch };
        }
        return null;
    }

    private static double[] ParseCropObject(JsonElement obj)
    {
        if (obj.ValueKind != JsonValueKind.Object) return null;
        var sub = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in obj.EnumerateObject()) sub[p.Name] = p.Value;
        if (!TryGetAny(sub, out _, "x") || !TryGetAny(sub, out _, "y") ||
            !TryGetAny(sub, out _, "w", "width") || !TryGetAny(sub, out _, "h", "height"))
        {
            return null;
        }
        double x = GetDoubleAny(sub, -1, "x");
        double y = GetDoubleAny(sub, -1, "y");
        double w = GetDoubleAny(sub, 0, "w", "width");
        double h = GetDoubleAny(sub, 0, "h", "height");
        if (x >= 0 && y >= 0 && w > 0 && h > 0)
        {
            return new[] { x, y, w, h };
        }
        return null;
    }

    private static object DispatchAction(string action, Dictionary<string, JsonElement> map)
    {
        return action switch
        {
            "list-windows" => HandleListWindows(map),
            "window-rect" => HandleWindowRect(map),
            "screen-info" => HandleScreenInfo(),
            "get-cursor" => HandleGetCursor(),
            "capture" => HandleCapture(map),
            "prepare-image" => HandlePrepareImage(map),
            "ocr" => HandleOcr(map),
            "template-match" => HandleTemplateMatch(map),
            "wake-lock" => HandleWakeLock(map),
            "bring-to-front" => HandleBringToFront(map),
            "click" => HandleClick(map),
            "mouse-move" => HandleMouseMove(map),
            "drag" => HandleDrag(map),
            "type-text" or "type" => HandleTypeText(map),
            "hotkey" => HandleHotkey(map),
            "scroll" => HandleScroll(map),
            "clipboard-read" => HandleClipboardRead(map),
            "clipboard-write" => HandleClipboardWrite(map),
            "list-ports" => HandleListPorts(map),
            _ => throw new Exception("Unsupported win32-desktop action: " + action)
        };
    }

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
}

internal static class NativeWin32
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

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT
    {
        public int X;
        public int Y;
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
    private static extern bool GetCursorPos(out POINT lpPoint);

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

    [DllImport("user32.dll")]
    private static extern uint GetDpiForSystem();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint SetThreadExecutionState(uint esFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("user32.dll")]
    private static extern bool IsClipboardFormatAvailable(uint format);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

    [DllImport("iphlpapi.dll", SetLastError = true)]
    private static extern uint GetExtendedTcpTable(
        IntPtr pTcpTable,
        ref int pdwSize,
        bool bOrder,
        int ulAf,
        int tableClass,
        uint reserved);

    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const int AF_INET = 2;
    private const int AF_INET6 = 23;
    private const int TCP_TABLE_OWNER_PID_LISTENER = 3;

    [StructLayout(LayoutKind.Sequential)]
    private struct MIB_TCPROW_OWNER_PID
    {
        public uint dwState;
        public uint dwLocalAddr;
        public uint dwLocalPort;
        public uint dwRemoteAddr;
        public uint dwRemotePort;
        public uint dwOwningPid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MIB_TCP6ROW_OWNER_PID
    {
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)]
        public byte[] ucLocalAddr;
        public uint dwLocalScopeId;
        public uint dwLocalPort;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)]
        public byte[] ucRemoteAddr;
        public uint dwRemoteScopeId;
        public uint dwRemotePort;
        public uint dwState;
        public uint dwOwningPid;
    }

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

    private const int DWMWA_CLOAKED = 14;
    private const int SM_CXSCREEN = 0;
    private const int SM_CYSCREEN = 1;
    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    private const int SW_RESTORE = 9;
    private const uint PW_RENDERFULLCONTENT = 2;

    private static bool _dpiInitialized;
    private static ImageCodecInfo _jpegCodec;

    public static void EnableDpiAwareness()
    {
        if (_dpiInitialized) return;
        _dpiInitialized = true;
        try
        {
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch { }
        try { SetProcessDPIAware(); } catch { }
    }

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

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static unsafe extern bool Process32FirstW(IntPtr hSnapshot, PROCESSENTRY32W* lppe);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static unsafe extern bool Process32NextW(IntPtr hSnapshot, PROCESSENTRY32W* lppe);

    private const uint TH32CS_SNAPPROCESS = 0x00000002;

    [StructLayout(LayoutKind.Sequential)]
    private unsafe struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        public fixed char szExeFile[260];
    }

    private static unsafe Dictionary<int, string> BuildProcessNameSnapshot()
    {
        var map = new Dictionary<int, string>(256)
        {
            [0] = "Idle",
            [4] = "System"
        };
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
        try
        {
            PROCESSENTRY32W entry = default;
            entry.dwSize = (uint)sizeof(PROCESSENTRY32W);
            if (Process32FirstW(snap, &entry))
            {
                do
                {
                    int pid = unchecked((int)entry.th32ProcessID);
                    if (pid > 0)
                    {
                        string exe = new string(entry.szExeFile);
                        if (!string.IsNullOrEmpty(exe))
                        {
                            map[pid] = Path.GetFileNameWithoutExtension(exe);
                        }
                    }
                } while (Process32NextW(snap, &entry));
            }
        }
        finally
        {
            CloseHandle(snap);
        }
        return map;
    }

    private static string GetProcessNameFast(int pid, Dictionary<int, string> cache, ref Dictionary<int, string> lazySnap)
    {
        if (cache.TryGetValue(pid, out string cached)) return cached;
        string name = "";
        if (pid == 0)
        {
            name = "Idle";
        }
        else if (pid == 4)
        {
            name = "System";
        }
        else
        {
            IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProc != IntPtr.Zero)
            {
                try
                {
                    var sb = new StringBuilder(512);
                    uint sz = (uint)sb.Capacity;
                    if (QueryFullProcessImageNameW(hProc, 0, sb, ref sz) && sz > 0)
                    {
                        name = Path.GetFileNameWithoutExtension(sb.ToString(0, (int)sz));
                    }
                }
                finally
                {
                    CloseHandle(hProc);
                }
            }
            if (string.IsNullOrEmpty(name))
            {
                lazySnap ??= BuildProcessNameSnapshot();
                if (lazySnap.TryGetValue(pid, out string snapName))
                {
                    name = snapName;
                }
            }
        }
        cache[pid] = name;
        return name;
    }

    public static uint SetWakeLock(bool enable)
    {
        uint flags = enable ? (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) : ES_CONTINUOUS;
        return SetThreadExecutionState(flags);
    }

    public static POINT GetCursorPosition()
    {
        if (!GetCursorPos(out POINT pt))
        {
            throw new Exception("GetCursorPos failed");
        }
        return pt;
    }

    public static Dictionary<string, object> GetScreenInfo()
    {
        int pw = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
        int ph = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
        int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        int vw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        int vh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        uint dpi = 96;
        try
        {
            uint d = GetDpiForSystem();
            if (d > 0) dpi = d;
        }
        catch { }

        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "native-dotnet",
            ["primary"] = new Dictionary<string, object> { ["x"] = 0, ["y"] = 0, ["width"] = pw, ["height"] = ph },
            ["virtual"] = new Dictionary<string, object> { ["x"] = vx, ["y"] = vy, ["width"] = vw, ["height"] = vh },
            ["width"] = vw,
            ["height"] = vh,
            ["originX"] = vx,
            ["originY"] = vy,
            ["dpi"] = (int)dpi,
            ["dpiScale"] = Math.Round(dpi / 96.0, 4)
        };
    }

    private static bool IsCloaked(IntPtr hWnd)
    {
        try
        {
            int hr = DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out int cloaked, sizeof(int));
            return hr == 0 && cloaked != 0;
        }
        catch
        {
            return false;
        }
    }

    public sealed class WindowInfo
    {
        public int Pid;
        public long WindowId;
        public string AppName;
        public string Title;
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public bool Visible;
        public bool Minimized;
        public bool OnScreen;
    }

    public static List<WindowInfo> ListWindows(string appFilter, int pidFilter, bool onScreenOnly)
    {
        var list = new List<WindowInfo>(32);
        var procNames = new Dictionary<int, string>(32);
        Dictionary<int, string> lazySnap = null;

        EnumWindows((hWnd, lParam) =>
        {
            bool visible = IsWindowVisible(hWnd);
            if (onScreenOnly && !visible) return true;
            bool cloaked = visible && IsCloaked(hWnd);
            if (onScreenOnly && cloaked) return true;

            int len = GetWindowTextLength(hWnd);
            if (onScreenOnly && len <= 0) return true;

            GetWindowThreadProcessId(hWnd, out uint rawPid);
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

            if (!GetWindowRect(hWnd, out RECT rect)) return true;
            int w = rect.Right - rect.Left;
            int h = rect.Bottom - rect.Top;
            bool minimized = IsIconic(hWnd);
            if (onScreenOnly && !minimized && (w <= 0 || h <= 0)) return true;

            string appName = GetProcessNameFast(p, procNames, ref lazySnap);
            if (!string.IsNullOrEmpty(appFilter))
            {
                bool matchApp = appName.IndexOf(appFilter, StringComparison.OrdinalIgnoreCase) >= 0;
                bool matchTitle = title.IndexOf(appFilter, StringComparison.OrdinalIgnoreCase) >= 0;
                if (!matchApp && !matchTitle) return true;
            }

            bool onScreen = visible && !cloaked && !minimized && w > 0 && h > 0;
            list.Add(new WindowInfo
            {
                Pid = p,
                WindowId = hWnd.ToInt64(),
                AppName = appName,
                Title = title,
                X = rect.Left,
                Y = rect.Top,
                Width = w,
                Height = h,
                Visible = visible,
                Minimized = minimized,
                OnScreen = onScreen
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
                using var proc = Process.GetProcessById(pid);
                if (proc.MainWindowHandle != IntPtr.Zero) return proc.MainWindowHandle;
            }
            catch { }
            var wins = ListWindows("", pid, true);
            if (wins.Count > 0) return new IntPtr(wins[0].WindowId);
        }
        return IntPtr.Zero;
    }

    public static WindowInfo GetWindowRectInfo(int pid, long windowId)
    {
        IntPtr hWnd = ResolveHwnd(pid, windowId);
        if (hWnd == IntPtr.Zero)
        {
            throw new Exception($"Target window not found for pid={pid}, window_id={windowId}");
        }
        if (!GetWindowRect(hWnd, out RECT rect))
        {
            throw new Exception($"GetWindowRect failed for window_id={hWnd.ToInt64()}");
        }
        GetWindowThreadProcessId(hWnd, out uint rawPid);
        return new WindowInfo
        {
            Pid = unchecked((int)rawPid),
            WindowId = hWnd.ToInt64(),
            X = rect.Left,
            Y = rect.Top,
            Width = rect.Right - rect.Left,
            Height = rect.Bottom - rect.Top,
            Visible = IsWindowVisible(hWnd),
            Minimized = IsIconic(hWnd)
        };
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

    public static long BringToFront(int pid, long windowId)
    {
        IntPtr hWnd = ResolveHwnd(pid, windowId);
        if (hWnd == IntPtr.Zero)
        {
            throw new Exception($"Target window not found for pid={pid}, window_id={windowId}");
        }
        if (IsIconic(hWnd))
        {
            ShowWindow(hWnd, SW_RESTORE);
        }
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
        return hWnd.ToInt64();
    }

    public static int[] MouseMove(int pid, long windowId, double x, double y)
    {
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);
        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero) throw new Exception($"Target window not found for pid={pid}, window_id={windowId}");
            if (!GetWindowRect(hWnd, out RECT rect)) throw new Exception($"GetWindowRect failed for window_id={hWnd.ToInt64()}");
            screenX = rect.Left + (int)Math.Round(x);
            screenY = rect.Top + (int)Math.Round(y);
        }
        MoveCursorAbsolute(screenX, screenY);
        return new[] { screenX, screenY };
    }

    public static int[] Click(int pid, long windowId, double x, double y, string button, int count)
    {
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);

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
                Thread.Sleep(60);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(10);
            if (!GetWindowRect(hWnd, out RECT rect))
            {
                throw new Exception($"GetWindowRect failed for window_id={hWnd.ToInt64()}");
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
        Thread.Sleep(5);
        int clicks = Math.Max(1, Math.Min(3, count));
        for (int i = 0; i < clicks; i++)
        {
            SendMouseEvent(0, 0, 0, downFlag);
            Thread.Sleep(5);
            SendMouseEvent(0, 0, 0, upFlag);
            if (i + 1 < clicks) Thread.Sleep(25);
        }

        return new[] { screenX, screenY };
    }

    public static int[] Drag(int pid, long windowId, double fromX, double fromY, double toX, double toY, string button, int durationMs, int steps)
    {
        int sx0 = (int)Math.Round(fromX);
        int sy0 = (int)Math.Round(fromY);
        int sx1 = (int)Math.Round(toX);
        int sy1 = (int)Math.Round(toY);

        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero) throw new Exception($"Target window not found for pid={pid}, window_id={windowId}");
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(60);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(10);
            if (!GetWindowRect(hWnd, out RECT rect)) throw new Exception($"GetWindowRect failed for window_id={hWnd.ToInt64()}");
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
        Thread.Sleep(10);
        SendMouseEvent(0, 0, 0, downFlag);
        try
        {
            Thread.Sleep(10);
            for (int i = 1; i <= nSteps; i++)
            {
                double t = (double)i / nSteps;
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
        return new[] { sx0, sy0, sx1, sy1 };
    }

    private static INPUT MakeKeyInput(ushort vk, ushort scan, uint flags)
    {
        return new INPUT
        {
            type = INPUT_KEYBOARD,
            u = new INPUTUNION
            {
                ki = new KEYBDINPUT
                {
                    wVk = vk,
                    wScan = scan,
                    dwFlags = flags,
                    time = 0,
                    dwExtraInfo = UIntPtr.Zero
                }
            }
        };
    }

    public static int TypeText(int pid, long windowId, bool hasPoint, double x, double y, string text)
    {
        if (hasPoint)
        {
            Click(pid, windowId, x, y, "left", 1);
            Thread.Sleep(15);
        }
        else if (pid > 0 || windowId > 0)
        {
            BringToFront(pid, windowId);
            Thread.Sleep(15);
        }

        string norm = (text ?? "").Replace("\r\n", "\n").Replace("\r", "\n");
        if (norm.Length == 0) return 0;

        var batch = new List<INPUT>(norm.Length * 2);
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
                batch.Add(MakeKeyInput(0, ch, KEYEVENTF_UNICODE));
                batch.Add(MakeKeyInput(0, ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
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
            if (offset < batch.Count) Thread.Sleep(5);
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
            if (c >= '0' && c <= '9') return c;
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
                case '`': return 0xC0;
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
        if (k.StartsWith("f") && k.Length >= 2 && int.TryParse(k.Substring(1), out int fn) && fn >= 1 && fn <= 24)
        {
            return (ushort)(0x6F + fn);
        }
        throw new Exception("Unsupported key name for Win32 fallback: " + raw);
    }

    public static string[] SendHotkey(int pid, long windowId, string keysCsv)
    {
        string[] parts = (keysCsv ?? "").Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
        return SendHotkeyArray(pid, windowId, parts);
    }

    public static string[] SendHotkeyArray(int pid, long windowId, string[] parts)
    {
        if (pid > 0 || windowId > 0)
        {
            BringToFront(pid, windowId);
            Thread.Sleep(15);
        }
        if (parts == null || parts.Length == 0) throw new Exception("No keys provided for hotkey action");

        var vks = new List<ushort>();
        var exts = new List<bool>();
        var cleaned = new List<string>();
        foreach (string p in parts)
        {
            string t = p == " " ? "space" : (p ?? "").Trim();
            if (t.Length == 0) continue;
            ushort vk = MapVirtualKey(t, out bool ext);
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
        try
        {
            uint sentDown = SendInput((uint)downs.Length, downs, cbSize);
            if (sentDown == 0 && downs.Length > 0)
            {
                throw new Exception("SendInput blocked by Windows UIPI or desktop lock (target window may be running elevated/Administrator).");
            }
            Thread.Sleep(10);
        }
        finally
        {
            SendInput((uint)ups.Length, ups, cbSize);
        }
        return cleaned.ToArray();
    }

    public static int[] Scroll(int pid, long windowId, bool hasPoint, double x, double y, string direction, int amount, string by)
    {
        int screenX = (int)Math.Round(x);
        int screenY = (int)Math.Round(y);
        bool moveCursor = hasPoint;

        if (pid > 0 || windowId > 0)
        {
            IntPtr hWnd = ResolveHwnd(pid, windowId);
            if (hWnd == IntPtr.Zero) throw new Exception($"Target window not found for pid={pid}, window_id={windowId}");
            if (IsIconic(hWnd))
            {
                ShowWindow(hWnd, SW_RESTORE);
                Thread.Sleep(60);
            }
            SetForegroundWindow(hWnd);
            Thread.Sleep(10);
            if (GetWindowRect(hWnd, out RECT rect))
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
            Thread.Sleep(5);
        }

        string dir = (direction ?? "down").Trim().ToLowerInvariant();
        int mult = string.Equals(by, "page", StringComparison.OrdinalIgnoreCase) ? 5 : 1;
        int steps = Math.Max(1, Math.Min(250, amount * mult));
        uint flag = (dir == "left" || dir == "right") ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
        int delta = (dir == "up" || dir == "right") ? 120 : -120;

        for (int i = 0; i < steps; i++)
        {
            SendMouseEvent(0, 0, unchecked((uint)delta), flag);
            if (i + 1 < steps) Thread.Sleep(5);
        }

        return new[] { screenX, screenY, steps };
    }

    private static T RunSta<T>(Func<T> fn)
    {
        if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA)
        {
            return fn();
        }
        T result = default;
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
        int[] delays = { 20, 40, 80, 150, 250 };
        for (int attempt = 0; attempt < delays.Length; attempt++)
        {
            try
            {
                return fn();
            }
            catch (ExternalException)
            {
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
        var res = new Dictionary<string, object>
        {
            ["has_text"] = hasText,
            ["has_image"] = hasImage,
            ["has_files"] = hasFiles
        };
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
                var files = new List<string>();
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
                using Image src = Image.FromFile(full);
                using Bitmap copy = new Bitmap(src);
                Clipboard.SetImage(copy);
                return "image";
            }
            if (!string.IsNullOrEmpty(filePath))
            {
                string full = Path.GetFullPath(filePath);
                if (!File.Exists(full) && !Directory.Exists(full)) throw new FileNotFoundException("file_path not found", full);
                var sc = new StringCollection { full };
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

    // ---- Native Win32 GetExtendedTcpTable (IPv4 + IPv6 TCP Listeners) ----
    private sealed class PortEntry
    {
        public string LocalAddress;
        public int Port;
        public int Pid;
        public string Name;
    }

    public static List<Dictionary<string, object>> ListListeningTcpPorts(HashSet<int> filterPorts)
    {
        var raw = new List<PortEntry>(64);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var procNames = new Dictionary<int, string>(64);
        Dictionary<int, string> lazySnap = null;

        CollectTcpListeners(AF_INET, raw, seen, procNames, ref lazySnap, filterPorts);
        CollectTcpListeners(AF_INET6, raw, seen, procNames, ref lazySnap, filterPorts);

        raw.Sort((a, b) =>
        {
            int c = a.Port.CompareTo(b.Port);
            if (c != 0) return c;
            return string.Compare(a.LocalAddress, b.LocalAddress, StringComparison.OrdinalIgnoreCase);
        });

        var result = new List<Dictionary<string, object>>(raw.Count);
        foreach (var e in raw)
        {
            result.Add(new Dictionary<string, object>
            {
                ["localAddress"] = e.LocalAddress,
                ["port"] = e.Port,
                ["pid"] = e.Pid,
                ["name"] = e.Name
            });
        }
        return result;
    }

    private static void CollectTcpListeners(
        int af,
        List<PortEntry> output,
        HashSet<string> seen,
        Dictionary<int, string> procNames,
        ref Dictionary<int, string> lazySnap,
        HashSet<int> filterPorts)
    {
        int bufSize = 0;
        uint ret = GetExtendedTcpTable(IntPtr.Zero, ref bufSize, true, af, TCP_TABLE_OWNER_PID_LISTENER, 0);
        if (bufSize <= 0) return;

        IntPtr buf = Marshal.AllocHGlobal(bufSize);
        try
        {
            ret = GetExtendedTcpTable(buf, ref bufSize, true, af, TCP_TABLE_OWNER_PID_LISTENER, 0);
            if (ret == 122) // ERROR_INSUFFICIENT_BUFFER
            {
                Marshal.FreeHGlobal(buf);
                buf = Marshal.AllocHGlobal(bufSize);
                ret = GetExtendedTcpTable(buf, ref bufSize, true, af, TCP_TABLE_OWNER_PID_LISTENER, 0);
            }
            if (ret != 0) return;

            int numEntries = Marshal.ReadInt32(buf);
            IntPtr rowPtr = IntPtr.Add(buf, 4);

            if (af == AF_INET)
            {
                int rowSize = Marshal.SizeOf<MIB_TCPROW_OWNER_PID>();
                for (int i = 0; i < numEntries; i++)
                {
                    var row = Marshal.PtrToStructure<MIB_TCPROW_OWNER_PID>(rowPtr);
                    rowPtr = IntPtr.Add(rowPtr, rowSize);

                    int port = (int)(((row.dwLocalPort & 0xFF) << 8) | ((row.dwLocalPort >> 8) & 0xFF));
                    if (filterPorts != null && !filterPorts.Contains(port)) continue;

                    string addr = new IPAddress(row.dwLocalAddr).ToString();
                    int pid = unchecked((int)row.dwOwningPid);
                    string key = $"{port}:{pid}:{addr}";
                    if (!seen.Add(key)) continue;

                    output.Add(new PortEntry
                    {
                        LocalAddress = addr,
                        Port = port,
                        Pid = pid,
                        Name = GetProcessNameFast(pid, procNames, ref lazySnap)
                    });
                }
            }
            else if (af == AF_INET6)
            {
                int rowSize = Marshal.SizeOf<MIB_TCP6ROW_OWNER_PID>();
                for (int i = 0; i < numEntries; i++)
                {
                    var row = Marshal.PtrToStructure<MIB_TCP6ROW_OWNER_PID>(rowPtr);
                    rowPtr = IntPtr.Add(rowPtr, rowSize);

                    int port = (int)(((row.dwLocalPort & 0xFF) << 8) | ((row.dwLocalPort >> 8) & 0xFF));
                    if (filterPorts != null && !filterPorts.Contains(port)) continue;

                    var ip = new IPAddress(row.ucLocalAddr);
                    string addr = (row.dwLocalScopeId != 0 && ip.IsIPv6LinkLocal)
                        ? new IPAddress(row.ucLocalAddr, row.dwLocalScopeId).ToString()
                        : ip.ToString();
                    int pid = unchecked((int)row.dwOwningPid);
                    string key = $"{port}:{pid}:{addr}";
                    if (!seen.Add(key)) continue;

                    output.Add(new PortEntry
                    {
                        LocalAddress = addr,
                        Port = port,
                        Pid = pid,
                        Name = GetProcessNameFast(pid, procNames, ref lazySnap)
                    });
                }
            }
        }
        finally
        {
            if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
        }
    }

    // ---- Parallel Coarse-to-Fine NCC Template Matcher (LockBits BGRA32) ----
    private static unsafe byte[] ToGrayBgra32(Bitmap bmp, out int w, out int h)
    {
        w = bmp.Width;
        h = bmp.Height;
        var rect = new Rectangle(0, 0, w, h);
        var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            int stride = data.Stride;
            byte[] gray = new byte[w * h];
            byte* basePtr = (byte*)data.Scan0;
            for (int y = 0; y < h; y++)
            {
                byte* row = basePtr + (y * stride);
                int gOff = y * w;
                for (int x = 0; x < w; x++)
                {
                    int p = x * 4;
                    gray[gOff + x] = (byte)((row[p + 2] * 77 + row[p + 1] * 150 + row[p] * 29) >> 8);
                }
            }
            return gray;
        }
        finally
        {
            bmp.UnlockBits(data);
        }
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
