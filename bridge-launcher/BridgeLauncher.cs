using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

internal static class Program
{
    private const int DefaultBridgePort = 19001;
    private static int bridgePort = DefaultBridgePort;
    private static string BridgeHealthUrl
    {
        get { return "http://127.0.0.1:" + bridgePort + "/api/health"; }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var baseDir = AppDomain.CurrentDomain.BaseDirectory;
            var logDir = baseDir;
            try
            {
                var probe = Path.Combine(baseDir, ".bridge-write-test-" + Guid.NewGuid().ToString("N"));
                File.WriteAllText(probe, "");
                File.Delete(probe);
            }
            catch
            {
                logDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PS-to-Web");
                Directory.CreateDirectory(logDir);
            }
            var logPath = Path.Combine(logDir, "BridgeLauncher.log");
            Log(logPath, "launcher start");
            bridgePort = ResolveBridgePort(logPath);
            Log(logPath, "bridge port: " + bridgePort);

            if (CheckHealth(logPath))
            {
                Log(logPath, "bridge already healthy");
                return 0;
            }

            // A running server can be reachable on the port even when the HTTP
            // health check is affected by a system proxy. Do not launch a second
            // node process in that case.
            if (IsPortOpen(logPath))
            {
                Log(logPath, "port " + bridgePort + " is open; assume bridge already running");
                return 0;
            }

            var serverScriptPath = Path.Combine(baseDir, "server.mjs");
            if (!File.Exists(serverScriptPath))
            {
                Log(logPath, "server.mjs missing");
                return 2;
            }

            // shared-data lives next to bridge-server for dev; installed under Program Files
            // is read-only for the user, so fall back to LocalAppData in that case.
            var parentInfo = Directory.GetParent(baseDir);
            var parentDir = parentInfo != null ? parentInfo.FullName : baseDir;
            var sharedDataDir = Path.Combine(parentDir, "shared-data");
            try
            {
                Directory.CreateDirectory(sharedDataDir);
                var probe = Path.Combine(sharedDataDir, ".write-test-" + Guid.NewGuid().ToString("N"));
                File.WriteAllText(probe, "");
                File.Delete(probe);
            }
            catch
            {
                sharedDataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PS-to-Web", "shared-data");
                Directory.CreateDirectory(sharedDataDir);
            }
            Log(logPath, "shared data: " + sharedDataDir);

            var nodePath = ResolveNodePath(logPath);
            if (string.IsNullOrWhiteSpace(nodePath) || !File.Exists(nodePath))
            {
                Log(logPath, "node executable missing");
                return 3;
            }

            Log(logPath, "launch mode: direct hidden node process");
            Log(logPath, "working directory: " + baseDir);
            Log(logPath, "server script: " + serverScriptPath);
            Log(logPath, "node path: " + nodePath);

            var processStartInfo = new ProcessStartInfo
            {
                FileName = nodePath,
                Arguments = Quote(serverScriptPath),
                WorkingDirectory = baseDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            processStartInfo.EnvironmentVariables["BRIDGE_DATA_DIR"] = sharedDataDir;
            processStartInfo.EnvironmentVariables["BRIDGE_PORT"] = bridgePort.ToString();
            var process = Process.Start(processStartInfo);

            if (process == null)
            {
                Log(logPath, "process start returned null");
                return 4;
            }

            Log(logPath, "node launched, pid=" + process.Id);
            return 0;
        }
        catch (Exception error)
        {
            try
            {
                var baseDir = AppDomain.CurrentDomain.BaseDirectory;
                var logPath = Path.Combine(baseDir, "BridgeLauncher.log");
                Log(logPath, "launcher exception: " + error);
            }
            catch { }
            return 9;
        }
    }

    private static bool CheckHealth(string logPath)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(BridgeHealthUrl);
            request.Method = "GET";
            request.Proxy = null;
            request.Timeout = 5000;
            request.ReadWriteTimeout = 5000;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                var body = reader.ReadToEnd();
                var ok = (int)response.StatusCode >= 200 && (int)response.StatusCode < 300 &&
                    Regex.IsMatch(body, "\"app\"\\s*:\\s*\"web-transporter\"");
                Log(logPath, "health check " + (ok ? "ok" : "not_ok"));
                return ok;
            }
        }
        catch (Exception error)
        {
            Log(logPath, "health check failed: " + error.Message);
            return false;
        }
    }

    private static bool IsPortOpen(string logPath)
    {
        try
        {
            using (var client = new TcpClient())
            {
                var async = client.BeginConnect(IPAddress.Loopback, bridgePort, null, null);
                if (!async.AsyncWaitHandle.WaitOne(1500)) return false;
                client.EndConnect(async);
                return true;
            }
        }
        catch (Exception error)
        {
            Log(logPath, "port probe failed: " + error.Message);
            return false;
        }
    }

    // 端口配置由 UXP 面板写入插件数据目录（bridge-port.json）。这里只读取
    // 明确允许的备用端口；没有配置时仍用默认 19001。
    private static int ResolveBridgePort(string logPath)
    {
        foreach (var arg in Environment.GetCommandLineArgs())
        {
            int argPort;
            if (int.TryParse(arg, out argPort) && argPort >= 19001 && argPort <= 19005) return argPort;
        }

        var candidates = new List<string>();
        candidates.Add(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "bridge-port.json"));
        try
        {
            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(localAppData))
            {
                candidates.Add(Path.Combine(localAppData, "PS-to-Web", "bridge-port.json"));
                candidates.Add(Path.Combine(localAppData, "PS-to-Web", "shared-data", "bridge-port.json"));
            }
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            var uxpRoot = Path.Combine(appData, "Adobe", "UXP", "PluginsStorage", "PHSP");
            if (Directory.Exists(uxpRoot))
            {
                foreach (var versionDir in Directory.GetDirectories(uxpRoot))
                {
                    foreach (var channel in new[] { "Developer", "Plugins" })
                    {
                        candidates.Add(Path.Combine(versionDir, channel, "com.pstransporter.plugin", "PluginData", "bridge-port.json"));
                    }
                }
            }
        }
        catch { /* use default */ }

        string newestPath = "";
        var newestTime = DateTime.MinValue;
        foreach (var candidate in candidates)
        {
            try
            {
                if (!File.Exists(candidate)) continue;
                var time = File.GetLastWriteTimeUtc(candidate);
                if (time > newestTime) { newestTime = time; newestPath = candidate; }
            }
            catch { /* ignore unreadable candidate */ }
        }
        if (!string.IsNullOrEmpty(newestPath))
        {
            try
            {
                var match = Regex.Match(File.ReadAllText(newestPath), "\"port\"\\s*:\\s*(\\d+)");
                int port;
                if (match.Success && int.TryParse(match.Groups[1].Value, out port) && port >= 19001 && port <= 19005)
                {
                    Log(logPath, "bridge port file: " + newestPath);
                    return port;
                }
            }
            catch { /* use default */ }
        }
        return DefaultBridgePort;
    }

    private static string ResolveNodePath(string logPath)
    {
        var candidates = new[]
        {
            @"C:\Program Files\Adobe\Adobe Creative Cloud Experience\libs\node.exe",
            @"C:\Program Files\nodejs\node.exe",
            @"C:\Program Files (x86)\nodejs\node.exe",
        };

        foreach (var candidate in candidates)
        {
            if (File.Exists(candidate))
            {
                Log(logPath, "node resolved: " + candidate);
                return candidate;
            }
        }

        try
        {
            var probe = Process.Start(new ProcessStartInfo
            {
                FileName = "where.exe",
                Arguments = "node",
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            if (probe == null) return string.Empty;
            var output = probe.StandardOutput.ReadToEnd();
            probe.WaitForExit(1500);
            foreach (var raw in output.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                var line = raw.Trim();
                if (!line.EndsWith("node.exe", StringComparison.OrdinalIgnoreCase)) continue;
                if (line.IndexOf("Adobe Photoshop", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                Log(logPath, "node resolved from PATH: " + line);
                return line;
            }
        }
        catch (Exception error)
        {
            Log(logPath, "where node failed: " + error.Message);
        }

        return string.Empty;
    }

    private static string Quote(string value)
    {
        return "\"" + (value ?? string.Empty).Replace("\"", "\\\"") + "\"";
    }

    private static void Log(string logPath, string message)
    {
        var line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine;
        File.AppendAllText(logPath, line, Encoding.UTF8);
    }
}
