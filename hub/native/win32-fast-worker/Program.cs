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

        // Start lightweight Double-Esc emergency stop monitor (Skydive-style takeover safety)
        EmergencyStopMonitor.Start();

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
            "ui-tree" or "ui_tree" => HandleUiTree(map),
            "ui-invoke" or "ui_invoke" => HandleUiInvoke(map),
            "annotate" => HandleAnnotate(map),
            "emergency-stop-status" => EmergencyStopMonitor.GetStatus(),
            "emergency-stop-reset" => HandleEmergencyStopReset(),
            "emergency-stop-trigger" => HandleEmergencyStopTrigger(),
            _ => throw new Exception("Unsupported win32-desktop action: " + action)
        };
    }
}
