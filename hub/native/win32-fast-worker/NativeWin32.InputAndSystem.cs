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
}
