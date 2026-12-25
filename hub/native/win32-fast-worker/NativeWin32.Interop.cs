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
}
