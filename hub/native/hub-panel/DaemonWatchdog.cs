using System.Diagnostics;
using System.Net.Http;

namespace HubPanel;

internal sealed class DaemonWatchdog : IDisposable
{
    private static readonly HttpClient Http = new()
    {
        Timeout = TimeSpan.FromMilliseconds(1600)
    };

    private readonly string _healthUrl;
    private readonly System.Threading.Timer _timer;
    private int _probing;
    private int _consecutiveFailures;
    private long _lastSpawnTicks;
    private bool _disposed;

    public DaemonWatchdog(int mcpPort = 28790)
    {
        _healthUrl = $"http://127.0.0.1:{mcpPort}/health";
        _timer = new System.Threading.Timer(_ => _ = ProbeAndHealAsync(forceImmediateSpawn: false), null, 150, 3000);
    }

    public void TriggerImmediateHeal()
    {
        if (_disposed) return;
        _ = ProbeAndHealAsync(forceImmediateSpawn: true);
    }

    private async Task ProbeAndHealAsync(bool forceImmediateSpawn)
    {
        if (_disposed) return;
        if (Interlocked.Exchange(ref _probing, 1) == 1) return;

        try
        {
            using HttpResponseMessage res = await Http.GetAsync(_healthUrl).ConfigureAwait(false);
            if (res.IsSuccessStatusCode)
            {
                _consecutiveFailures = 0;
                return;
            }
            _consecutiveFailures++;
        }
        catch
        {
            _consecutiveFailures++;
        }
        finally
        {
            Interlocked.Exchange(ref _probing, 0);
        }

        if (forceImmediateSpawn || _consecutiveFailures >= 1)
        {
            TrySpawnDaemonHidden();
        }
    }

    private void TrySpawnDaemonHidden()
    {
        long now = Environment.TickCount64;
        long prev = Interlocked.Read(ref _lastSpawnTicks);
        if (prev != 0 && (now - prev) < 9000) return;
        Interlocked.Exchange(ref _lastSpawnTicks, now);

        string? runAllScript = LocateRunAllScript();
        if (string.IsNullOrEmpty(runAllScript)) return;

        string? nodeExe = LocateNodeExecutable();
        if (string.IsNullOrEmpty(nodeExe)) return;

        string hubDir = Path.GetDirectoryName(runAllScript)!;
        try
        {
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = $"\"{runAllScript}\"",
                WorkingDirectory = hubDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            Process.Start(psi);
        }
        catch
        {
            // Next watchdog tick will retry automatically
        }
    }

    private static string? LocateRunAllScript()
    {
        string? dir = AppContext.BaseDirectory;
        for (int depth = 0; depth < 7 && !string.IsNullOrEmpty(dir); depth++)
        {
            string direct = Path.Combine(dir, "run-all.mjs");
            if (File.Exists(direct)) return direct;

            string subHub = Path.Combine(dir, "hub", "run-all.mjs");
            if (File.Exists(subHub)) return subHub;

            dir = Directory.GetParent(dir)?.FullName;
        }
        return null;
    }

    private static string? LocateNodeExecutable()
    {
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string standard = Path.Combine(pf, "nodejs", "node.exe");
        if (File.Exists(standard)) return standard;

        string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
        string? shimFallback = null;
        foreach (string part in pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                string trimmed = part.Trim().TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (trimmed.EndsWith($"{Path.DirectorySeparatorChar}mise{Path.DirectorySeparatorChar}shims", StringComparison.OrdinalIgnoreCase) ||
                    trimmed.EndsWith("/mise/shims", StringComparison.OrdinalIgnoreCase))
                {
                    string? miseRoot = Directory.GetParent(trimmed)?.FullName;
                    string installsNode = miseRoot is not null ? Path.Combine(miseRoot, "installs", "node") : "";
                    if (!string.IsNullOrEmpty(installsNode) && Directory.Exists(installsNode))
                    {
                        foreach (string verDir in Directory.GetDirectories(installsNode).OrderByDescending(d => d))
                        {
                            string realNode = Path.Combine(verDir, "node.exe");
                            if (File.Exists(realNode)) return realNode;
                        }
                    }
                    string shimCandidate = Path.Combine(trimmed, "node.exe");
                    if (File.Exists(shimCandidate)) shimFallback ??= shimCandidate;
                    continue;
                }

                string candidate = Path.Combine(trimmed, "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch
            {
                // Ignore malformed PATH entry
            }
        }
        return shimFallback ?? "node.exe";
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _timer.Dispose();
    }
}
