using System.Diagnostics;
using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace HubPanel;


internal sealed class PanelSettings
{
    public int WidthDip { get; set; } = HubPanelForm.DefaultExpandedWidthDip;
    public bool HoverOpen { get; set; } = true;
    public bool Pinned { get; set; }
    public bool DockedRight { get; set; } = true;
}
