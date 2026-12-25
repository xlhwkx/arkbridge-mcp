using System;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Runtime.InteropServices;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using FlaUI.UIA3;

namespace Win32FastWorker;

internal static class NativeUia
{
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    private static readonly object UiaLock = new object();
    private static UIA3Automation _automation;

    private static UIA3Automation EnsureAutomation()
    {
        lock (UiaLock)
        {
            _automation ??= new UIA3Automation();
            return _automation;
        }
    }

    private static IntPtr ResolveTargetHwnd(int pid, long windowId)
    {
        if (windowId > 0)
        {
            return new IntPtr(windowId);
        }
        if (pid > 0)
        {
            var info = NativeWin32.GetWindowRectInfo(pid, 0);
            if (info.WindowId > 0) return new IntPtr(info.WindowId);
        }
        return GetForegroundWindow();
    }

    private static string SafeStr(Func<string> getter, int maxLen = 160)
    {
        try
        {
            string s = getter() ?? "";
            if (s.Length > maxLen) return s.Substring(0, maxLen) + "...";
            return s;
        }
        catch
        {
            return "";
        }
    }

    private static bool SafeBool(Func<bool> getter, bool fallback = false)
    {
        try { return getter(); } catch { return fallback; }
    }

    private static List<string> DetectPatterns(AutomationElement el)
    {
        var list = new List<string>(6);
        try { if (el.Patterns.Invoke.IsSupported) list.Add("Invoke"); } catch { }
        try { if (el.Patterns.Toggle.IsSupported) list.Add("Toggle"); } catch { }
        try { if (el.Patterns.Value.IsSupported) list.Add("Value"); } catch { }
        try { if (el.Patterns.SelectionItem.IsSupported) list.Add("SelectionItem"); } catch { }
        try { if (el.Patterns.ExpandCollapse.IsSupported) list.Add("ExpandCollapse"); } catch { }
        try { if (el.Patterns.Scroll.IsSupported) list.Add("Scroll"); } catch { }
        return list;
    }

    private static Dictionary<string, object> SerializeElement(AutomationElement el, int index, int depth)
    {
        string name = SafeStr(() => el.Name, 160);
        string automationId = SafeStr(() => el.AutomationId, 120);
        string className = SafeStr(() => el.ClassName, 100);
        string controlType = "";
        try { controlType = el.ControlType.ToString(); } catch { }
        bool isEnabled = SafeBool(() => el.IsEnabled, true);
        bool isOffscreen = SafeBool(() => el.IsOffscreen, false);
        string val = "";
        try
        {
            if (el.Patterns.Value.IsSupported)
            {
                val = SafeStr(() => el.Patterns.Value.Pattern.Value.ValueOrDefault, 120);
            }
        }
        catch { }

        Rectangle rect = Rectangle.Empty;
        try { rect = el.BoundingRectangle; } catch { }

        int x = rect.X;
        int y = rect.Y;
        int w = Math.Max(0, rect.Width);
        int h = Math.Max(0, rect.Height);

        var node = new Dictionary<string, object>
        {
            ["index"] = index,
            ["depth"] = depth,
            ["control_type"] = controlType,
            ["name"] = name,
            ["automation_id"] = automationId,
            ["class_name"] = className,
            ["is_enabled"] = isEnabled,
            ["is_offscreen"] = isOffscreen,
            ["patterns"] = DetectPatterns(el),
            ["bounds"] = new Dictionary<string, object>
            {
                ["x"] = x,
                ["y"] = y,
                ["width"] = w,
                ["height"] = h,
                ["cx"] = w > 0 ? x + w / 2 : x,
                ["cy"] = h > 0 ? y + h / 2 : y
            }
        };
        if (!string.IsNullOrEmpty(val)) node["value"] = val;
        return node;
    }

    public static Dictionary<string, object> GetUiTree(
        int pid,
        long windowId,
        int maxDepth,
        int maxNodes,
        string filterText,
        string controlTypeFilter,
        bool includeOffscreen)
    {
        maxDepth = Math.Clamp(maxDepth <= 0 ? 5 : maxDepth, 1, 10);
        maxNodes = Math.Clamp(maxNodes <= 0 ? 120 : maxNodes, 1, 300);
        string filterLow = (filterText ?? "").Trim().ToLowerInvariant();
        string ctFilterLow = (controlTypeFilter ?? "").Trim().ToLowerInvariant();

        IntPtr hwnd = ResolveTargetHwnd(pid, windowId);
        if (hwnd == IntPtr.Zero)
        {
            throw new Exception("Unable to resolve target window for UIA3 tree inspection.");
        }

        var auto = EnsureAutomation();
        var root = auto.FromHandle(hwnd);
        if (root == null)
        {
            throw new Exception($"UIA3 could not attach to window handle {hwnd.ToInt64()}.");
        }

        var nodes = new List<Dictionary<string, object>>(Math.Min(maxNodes, 128));
        var queue = new Queue<(AutomationElement el, int depth)>();
        queue.Enqueue((root, 0));
        int visited = 0;
        const int maxVisited = 2500;
        bool truncated = false;

        while (queue.Count > 0 && nodes.Count < maxNodes && visited < maxVisited)
        {
            var (cur, depth) = queue.Dequeue();
            visited++;

            bool isOffscreen = SafeBool(() => cur.IsOffscreen, false);
            if (!includeOffscreen && isOffscreen && depth > 0)
            {
                continue;
            }

            string name = SafeStr(() => cur.Name, 160);
            string autoId = SafeStr(() => cur.AutomationId, 120);
            string ct = "";
            try { ct = cur.ControlType.ToString(); } catch { }

            bool matchesText = string.IsNullOrEmpty(filterLow)
                || name.ToLowerInvariant().Contains(filterLow)
                || autoId.ToLowerInvariant().Contains(filterLow);
            bool matchesCt = string.IsNullOrEmpty(ctFilterLow)
                || ct.ToLowerInvariant().Contains(ctFilterLow);

            if (matchesText && matchesCt)
            {
                nodes.Add(SerializeElement(cur, nodes.Count, depth));
            }

            if (depth < maxDepth && nodes.Count < maxNodes)
            {
                AutomationElement[] children = null;
                try { children = cur.FindAllChildren(); } catch { }
                if (children != null)
                {
                    foreach (var child in children)
                    {
                        if (child != null) queue.Enqueue((child, depth + 1));
                    }
                }
            }
        }

        if (queue.Count > 0) truncated = true;

        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "flaui-uia3",
            ["window_id"] = hwnd.ToInt64(),
            ["window_name"] = SafeStr(() => root.Name, 160),
            ["visited"] = visited,
            ["count"] = nodes.Count,
            ["truncated"] = truncated,
            ["elements"] = nodes
        };
    }

    public static Dictionary<string, object> InvokeUiElement(
        int pid,
        long windowId,
        string automationId,
        string name,
        string controlType,
        int matchIndex,
        string operation,
        string valueText,
        bool highlightBefore)
    {
        EmergencyStopMonitor.ThrowIfStopped();

        IntPtr hwnd = ResolveTargetHwnd(pid, windowId);
        if (hwnd == IntPtr.Zero)
        {
            throw new Exception("Unable to resolve target window for UIA3 invoke.");
        }

        string targetAutoId = (automationId ?? "").Trim();
        string targetName = (name ?? "").Trim();
        string targetCt = (controlType ?? "").Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(targetAutoId) && string.IsNullOrEmpty(targetName) && string.IsNullOrEmpty(targetCt))
        {
            throw new Exception("ui_invoke requires at least one selector: automationId, name, or controlType.");
        }

        var auto = EnsureAutomation();
        var root = auto.FromHandle(hwnd);
        if (root == null)
        {
            throw new Exception($"UIA3 could not attach to window handle {hwnd.ToInt64()}.");
        }

        var matches = new List<AutomationElement>();
        var queue = new Queue<(AutomationElement el, int depth)>();
        queue.Enqueue((root, 0));
        int visited = 0;

        while (queue.Count > 0 && visited < 2500)
        {
            var (cur, depth) = queue.Dequeue();
            visited++;

            string curAutoId = SafeStr(() => cur.AutomationId, 160);
            string curName = SafeStr(() => cur.Name, 160);
            string curCt = "";
            try { curCt = cur.ControlType.ToString(); } catch { }

            bool okAuto = string.IsNullOrEmpty(targetAutoId)
                || string.Equals(curAutoId, targetAutoId, StringComparison.OrdinalIgnoreCase);
            bool okName = string.IsNullOrEmpty(targetName)
                || curName.IndexOf(targetName, StringComparison.OrdinalIgnoreCase) >= 0;
            bool okCt = string.IsNullOrEmpty(targetCt)
                || curCt.ToLowerInvariant().Contains(targetCt);

            if (depth > 0 && okAuto && okName && okCt)
            {
                matches.Add(cur);
                if (matches.Count > Math.Max(0, matchIndex) + 1) break;
            }

            if (depth < 8)
            {
                AutomationElement[] children = null;
                try { children = cur.FindAllChildren(); } catch { }
                if (children != null)
                {
                    foreach (var child in children)
                    {
                        if (child != null) queue.Enqueue((child, depth + 1));
                    }
                }
            }
        }

        if (matches.Count == 0)
        {
            return new Dictionary<string, object>
            {
                ["ok"] = false,
                ["engine"] = "flaui-uia3",
                ["error"] = "No matching UIA3 element found.",
                ["visited"] = visited
            };
        }

        int idx = Math.Clamp(matchIndex, 0, matches.Count - 1);
        var target = matches[idx];
        var serialized = SerializeElement(target, idx, 0);

        Rectangle rect = Rectangle.Empty;
        try { rect = target.BoundingRectangle; } catch { }

        if (highlightBefore && rect.Width > 0 && rect.Height > 0)
        {
            SkydiveOverlay.Annotate(new List<OverlayItem>
            {
                new OverlayItem
                {
                    Kind = "box",
                    X = rect.X,
                    Y = rect.Y,
                    W = rect.Width,
                    H = rect.Height,
                    Label = string.IsNullOrEmpty(targetName) ? targetAutoId : targetName,
                    ColorHex = "#00E5FF"
                }
            }, 900, true);
        }

        string op = (operation ?? "invoke").Trim().ToLowerInvariant();
        string executedMethod = op;

        if (op == "focus")
        {
            target.Focus();
            executedMethod = "focus";
        }
        else if (op == "set_value" || op == "set-value" || op == "value")
        {
            if (target.Patterns.Value.IsSupported)
            {
                target.Patterns.Value.Pattern.SetValue(valueText ?? "");
                executedMethod = "ValuePattern.SetValue";
            }
            else
            {
                throw new Exception("Target UIA3 element does not support ValuePattern.");
            }
        }
        else if (op == "expand" || op == "collapse" || op == "expand_collapse")
        {
            if (!target.Patterns.ExpandCollapse.IsSupported)
            {
                throw new Exception("Target UIA3 element does not support ExpandCollapsePattern.");
            }
            var pat = target.Patterns.ExpandCollapse.Pattern;
            if (op == "expand") pat.Expand();
            else if (op == "collapse") pat.Collapse();
            else if (pat.ExpandCollapseState.Value == ExpandCollapseState.Expanded) pat.Collapse();
            else pat.Expand();
            executedMethod = "ExpandCollapsePattern";
        }
        else
        {
            // Default: invoke -> toggle -> selectionItem -> click center
            if (target.Patterns.Invoke.IsSupported)
            {
                target.Patterns.Invoke.Pattern.Invoke();
                executedMethod = "InvokePattern.Invoke";
            }
            else if (target.Patterns.Toggle.IsSupported)
            {
                target.Patterns.Toggle.Pattern.Toggle();
                executedMethod = "TogglePattern.Toggle";
            }
            else if (target.Patterns.SelectionItem.IsSupported)
            {
                target.Patterns.SelectionItem.Pattern.Select();
                executedMethod = "SelectionItemPattern.Select";
            }
            else if (rect.Width > 0 && rect.Height > 0)
            {
                int cx = rect.X + rect.Width / 2;
                int cy = rect.Y + rect.Height / 2;
                NativeWin32.Click(0, 0, cx, cy, "left", 1);
                executedMethod = "fallback-click-center";
            }
            else
            {
                throw new Exception("Target UIA3 element supports no invoke pattern and has empty bounds.");
            }
        }

        return new Dictionary<string, object>
        {
            ["ok"] = true,
            ["engine"] = "flaui-uia3",
            ["method"] = executedMethod,
            ["match_count"] = matches.Count,
            ["element"] = serialized
        };
    }
}
