using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.ExceptionServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace DesktopReach
{
    internal sealed class DeviceSettings
    {
        public string workspace { get; set; }
        public string host { get; set; }
        public int port { get; set; }
        public string tlsCert { get; set; }
        public string tlsKey { get; set; }
    }

    internal sealed class AccessKey
    {
        public string id { get; set; }
        public string name { get; set; }
        public string createdAt { get; set; }
        public string token { get; set; }
    }

    internal sealed class ReadyMessage
    {
        public string type { get; set; }
        public string url { get; set; }
        public string publicCertificate { get; set; }
        public ControllerDevice[] controllers { get; set; }
    }

    internal sealed class PairedDevice
    {
        public string name { get; set; }
        public string url { get; set; }
        public string deviceName { get; set; }
        public string lastSeenAt { get; set; }
        public string status { get; set; }
        public string detail { get; set; }
    }

    internal sealed class ControllerDevice
    {
        public string computerName { get; set; }
        public string address { get; set; }
        public string keyName { get; set; }
        public bool connected { get; set; }
        public bool reading { get; set; }
        public string lastActiveAt { get; set; }
    }

    internal sealed class DeviceProcess
    {
        private readonly string project;
        private readonly string node;
        private readonly string dataDirectory;
        private volatile Process service;
        private volatile ControllerDevice[] controllers = new ControllerDevice[0];

        public DeviceProcess(string directory)
        {
            dataDirectory = directory;
            var current = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory);
            while (current != null && !File.Exists(Path.Combine(current.FullName, "src", "cli.mjs")))
                current = current.Parent;
            if (current == null)
                throw new InvalidOperationException("找不到 DesktopReach 项目。请从项目的 dist 目录运行程序。");
            project = current.FullName;
            node = FindExecutable("node.exe");
            if (node == null) throw new InvalidOperationException("未找到 Node.js。请安装 Node.js 22.12 或更高版本。");
        }

        public event Action Exited;

        public bool IsRunning
        {
            get
            {
                var current = service;
                return current != null && !current.HasExited;
            }
        }

        public ControllerDevice[] Controllers
        {
            get { return controllers; }
        }

        private string ConfigurationPath
        {
            get { return Path.Combine(dataDirectory, "device.json"); }
        }

        public string CertificateExportDirectory
        {
            get { return Path.Combine(dataDirectory, "公开证书"); }
        }

        public DeviceSettings LoadSettings()
        {
            return File.Exists(ConfigurationPath)
                ? Decode<DeviceSettings>(File.ReadAllText(ConfigurationPath, Encoding.UTF8))
                : null;
        }

        public Task SaveSettingsAsync(DeviceSettings settings)
        {
            var args = new List<string> {
                "configure", "--workspace", settings.workspace, "--host", settings.host,
                "--port", settings.port.ToString(System.Globalization.CultureInfo.InvariantCulture)
            };
            if (!string.IsNullOrEmpty(settings.tlsCert))
                args.AddRange(new[] { "--tls-cert", settings.tlsCert, "--tls-key", settings.tlsKey });
            return RunAsync(args.ToArray());
        }

        public async Task<AccessKey[]> ListKeysAsync()
        {
            return Decode<AccessKey[]>(await RunAsync("key", "list"));
        }

        public async Task<AccessKey> CreateKeyAsync(string name)
        {
            return Decode<AccessKey>(await RunAsync("key", "create", "--", name));
        }

        public Task RevokeKeyAsync(string id)
        {
            return RunAsync("key", "revoke", id);
        }

        public async Task<PairedDevice> ConfigureCodexAsync(string pairing)
        {
            return Decode<PairedDevice>(await RunAsync(pairing, 25000, "pair", "--codex", RequireCodex()));
        }

        public async Task<PairedDevice[]> ListConnectionsAsync()
        {
            return Decode<PairedDevice[]>(await RunAsync("connections", "list"));
        }

        public async Task<PairedDevice[]> CheckConnectionsAsync(int count)
        {
            var timeout = 10000 + 9000 * ((count + 7) / 8);
            return Decode<PairedDevice[]>(await RunAsync(null, timeout, "connections", "check"));
        }

        public async Task<PairedDevice> ReconnectAsync(string name)
        {
            return Decode<PairedDevice>(await RunAsync(null, 25000, "connections", "reconnect", name, "--codex", RequireCodex()));
        }

        public Task RemoveConnectionAsync(string name)
        {
            return RunAsync(null, 25000, "connections", "remove", name, "--codex", RequireCodex());
        }

        private static string RequireCodex()
        {
            var codex = FindExecutable("codex.exe");
            if (codex == null)
            {
                var codexBin = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenAI", "Codex", "bin");
                if (Directory.Exists(codexBin))
                    codex = Directory.EnumerateDirectories(codexBin)
                        .Select(directory => Path.Combine(directory, "codex.exe"))
                        .Where(File.Exists).OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
            }
            if (codex == null) throw new InvalidOperationException("未找到 Codex，请先安装 Codex 桌面版。");
            return codex;
        }

        public async Task<ReadyMessage> StartAsync()
        {
            await StopAsync();
            var ready = new TaskCompletionSource<ReadyMessage>();
            var errors = new StringBuilder();
            controllers = new ControllerDevice[0];
            var process = CreateProcess(true, new[] { "start", "--stop-with-stdin", "--show-controllers" });
            process.OutputDataReceived += (_, e) =>
            {
                if (string.IsNullOrEmpty(e.Data)) return;
                try
                {
                    var message = Decode<ReadyMessage>(e.Data);
                    if (message == null) return;
                    if (message.type == "ready" && Uri.IsWellFormedUriString(message.url, UriKind.Absolute))
                        ready.TrySetResult(message);
                    if (message.type == "controllers" && message.controllers != null && service == process)
                        controllers = message.controllers;
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
            };
            process.ErrorDataReceived += (_, e) =>
            {
                if (e.Data == null) return;
                lock (errors) errors.AppendLine(e.Data);
            };
            process.EnableRaisingEvents = true;
            process.Exited += (_, __) =>
            {
                lock (errors)
                    ready.TrySetException(new InvalidOperationException(ErrorText(errors.ToString(), "设备服务未能启动。")));
                var handler = Exited;
                if (handler != null) handler();
            };
            try
            {
                if (!process.Start()) throw new InvalidOperationException("设备服务未能启动。");
            }
            catch
            {
                process.Dispose();
                throw;
            }
            service = process;
            Exception failure = null;
            try
            {
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
                if (await Task.WhenAny(ready.Task, Task.Delay(26000)) != ready.Task)
                    throw new TimeoutException("设备服务启动超时。请检查设置后重试。");
                return await ready.Task;
            }
            catch (Exception error) { failure = error; }
            await StopAsync();
            ExceptionDispatchInfo.Capture(failure).Throw();
            return null;
        }

        public async Task StopAsync()
        {
            var process = service;
            if (process == null) return;
            await Task.Run(() =>
            {
                if (process.HasExited) return;
                try { process.StandardInput.Close(); }
                catch (IOException) { }
                if (process.WaitForExit(10000)) return;
                using (var stop = Process.Start(new ProcessStartInfo {
                    FileName = Path.Combine(Environment.SystemDirectory, "taskkill.exe"),
                    Arguments = "/PID " + process.Id + " /T /F",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                }))
                {
                    if (stop != null) stop.WaitForExit(4000);
                }
                if (!process.WaitForExit(4000)) throw new TimeoutException("设备服务未能退出。");
            });
            service = null;
            controllers = new ControllerDevice[0];
            process.Dispose();
        }

        private Task<string> RunAsync(params string[] args)
        {
            return RunAsync(null, 15000, args);
        }

        private Task<string> RunAsync(string input, int timeout, params string[] args)
        {
            return Task.Run(() =>
            {
                using (var process = CreateProcess(input != null, args))
                {
                    if (!process.Start()) throw new InvalidOperationException("无法运行 DesktopReach 设备命令。");
                    var output = process.StandardOutput.ReadToEndAsync();
                    var errors = process.StandardError.ReadToEndAsync();
                    if (input != null)
                    {
                        var bytes = Encoding.UTF8.GetBytes(input);
                        using (var stdin = process.StandardInput)
                        {
                            try { stdin.BaseStream.Write(bytes, 0, bytes.Length); }
                            catch (IOException) { }
                        }
                    }
                    if (!process.WaitForExit(timeout))
                    {
                        if (!process.HasExited) process.Kill();
                        throw new TimeoutException("设备命令执行超时。");
                    }
                    if (process.ExitCode != 0)
                        throw new InvalidOperationException(ErrorText(errors.GetAwaiter().GetResult(), "设备命令执行失败。"));
                    return output.GetAwaiter().GetResult();
                }
            });
        }

        private Process CreateProcess(bool redirectInput, string[] args)
        {
            var arguments = new[] { Path.Combine(project, "src", "cli.mjs"), args[0], "--data-dir", dataDirectory }
                .Concat(args.Skip(1));
            return new Process { StartInfo = new ProcessStartInfo {
                FileName = node,
                WorkingDirectory = project,
                Arguments = string.Join(" ", arguments.Select(Quote)),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = redirectInput,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            }};
        }

        private static string Quote(string argument)
        {
            // 遵循 Windows 参数解析规则，保留引号前和参数末尾的反斜杠。
            var result = new StringBuilder("\"");
            int backslashes = 0;
            foreach (char c in argument)
            {
                if (c == '\\') { backslashes++; continue; }
                result.Append('\\', backslashes * (c == '"' ? 2 : 1));
                if (c == '"') result.Append('\\');
                result.Append(c);
                backslashes = 0;
            }
            return result.Append('\\', backslashes * 2).Append('"').ToString();
        }

        private static string FindExecutable(string filename)
        {
            var paths = (Environment.GetEnvironmentVariable("Path") ?? "").Split(Path.PathSeparator);
            foreach (var entry in paths)
            {
                var path = entry.Trim().Trim('"');
                if (string.IsNullOrEmpty(path) || !Path.IsPathRooted(path)) continue;
                var candidate = Path.Combine(path, filename);
                if (File.Exists(candidate)) return candidate;
            }
            return null;
        }

        private static T Decode<T>(string json)
        {
            return new JavaScriptSerializer().Deserialize<T>(json);
        }

        private static string ErrorText(string output, string fallback)
        {
            return string.IsNullOrWhiteSpace(output) ? fallback : output.Trim().Split('\n')[0].Trim();
        }
    }
}
