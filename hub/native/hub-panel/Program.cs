using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;

internal static class Program
{
    private const string MutexName = @"Local\GeminiLocalMasterHubPanel_SingleInstance";
    private const string ShowMessageName = "WM_GEMINI_HUB_PANEL_SHOW";
    private const string DefaultStudioUrl = "http://127.0.0.1:28791/studio";
    private const string DefaultDrawerUrl = "http://127.0.0.1:28791/";
    private static readonly IntPtr HwndBroadcast = new(0xFFFF);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint RegisterWindowMessage(string lpString);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int SetCurrentProcessExplicitAppUserModelID(string appId);

    [STAThread]
    private static void Main(string[] args)
    {
        try { SetCurrentProcessExplicitAppUserModelID("ArkBridge.Studio.App"); } catch { }
        uint wmShow = RegisterWindowMessage(ShowMessageName);
        using var singleInstance = new Mutex(true, MutexName, out bool createdNew);
        if (!createdNew)
        {
            if (wmShow != 0)
            {
                PostMessage(HwndBroadcast, wmShow, IntPtr.Zero, IntPtr.Zero);
            }
            return;
        }

        bool useDrawer = args.Any(a => a.Equals("--drawer", StringComparison.OrdinalIgnoreCase));
        string targetUrl = ParseTargetUrl(args, useDrawer ? DefaultDrawerUrl : DefaultStudioUrl);

        using var watchdog = new DaemonWatchdog(28790);
        ApplicationConfiguration.Initialize();
        Form mainForm = useDrawer
            ? new HubPanelForm(targetUrl, wmShow)
            : new StudioWindowForm(targetUrl, watchdog);
        Application.Run(mainForm);
        GC.KeepAlive(singleInstance);
    }

    private static string ParseTargetUrl(string[] args, string fallbackUrl)
    {
        string? raw = null;
        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            if (arg.StartsWith("--url=", StringComparison.OrdinalIgnoreCase))
            {
                raw = arg["--url=".Length..].Trim();
                break;
            }
            if (arg.Equals("--url", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
            {
                raw = args[i + 1].Trim();
                break;
            }
        }

        if (!string.IsNullOrWhiteSpace(raw) &&
            Uri.TryCreate(raw, UriKind.Absolute, out Uri? parsed) &&
            (parsed.Scheme == Uri.UriSchemeHttp || parsed.Scheme == Uri.UriSchemeHttps) &&
            parsed.IsLoopback)
        {
            return parsed.AbsoluteUri;
        }

        return fallbackUrl;
    }
}
