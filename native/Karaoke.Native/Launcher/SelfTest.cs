using System.Diagnostics;
using System.Net.Http;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Karaoke.Native.Launcher;

/// <summary>
/// Karaoke.exe --selftest (FASE_5 §6.1): confere a pasta portátil sem abrir navegador nem bandeja.
/// Relatório em data\logs\selftest.json (também no stdout). Código 0 = tudo ok; 1 = alguma falha.
/// Usado pelo build (T5.7) e pelo teste em máquina limpa (T5.8).
/// </summary>
internal static class SelfTest
{
    private sealed record Check(string Id, string Status, string Detail, long Ms);

    public static int Run(PortableLayout layout)
    {
        AttachParentConsoleIfNeeded();
        var checks = new List<Check>();
        var env = layout.BackendEnvironment(0);
        env.Remove("KARAOKE_PORT");

        var missing = layout.MissingEssentials();
        checks.Add(new Check("layout", missing.Count == 0 ? "ok" : "fail",
            missing.Count == 0 ? layout.Root : "faltando: " + string.Join(", ", missing), 0));

        string? writeError = layout.EnsureWritableData();
        checks.Add(new Check("data_writable", writeError is null ? "ok" : "fail", writeError ?? layout.DataDir, 0));

        checks.Add(Tool("node", layout.NodeExe, ["--version"], env, TimeSpan.FromSeconds(20)));
        checks.Add(Tool("ffmpeg", layout.FfmpegExe, ["-hide_banner", "-version"], env, TimeSpan.FromSeconds(20)));
        checks.Add(Tool("ffprobe", layout.FfprobeExe, ["-hide_banner", "-version"], env, TimeSpan.FromSeconds(20)));
        checks.Add(Tool("yt_dlp", layout.YtDlpExe, ["--version"], env, TimeSpan.FromSeconds(60)));

        if (layout.HasWorker)
        {
            // 1ª execução do worker congelado num pendrive frio pode levar dezenas de segundos.
            var doctor = Tool("worker_doctor", layout.WorkerExe, ["doctor", "--json"], env, TimeSpan.FromSeconds(180), parseJson: true);
            checks.Add(doctor);
        }
        else
        {
            checks.Add(new Check("worker_doctor", "skipped", "variante sem worker\\ (só toca músicas já preparadas)", 0));
        }

        checks.Add(MicMonitorCheck(layout.SelfExe));

        if (checks.All(c => c.Id is not ("layout" or "data_writable" or "node") || c.Status == "ok"))
        {
            checks.AddRange(BackendChecks(layout));
        }
        else
        {
            checks.Add(new Check("backend", "skipped", "pré-requisitos do backend falharam", 0));
        }

        bool ok = checks.All(c => c.Status is "ok" or "skipped");
        var report = new JsonObject
        {
            ["ok"] = ok,
            ["root"] = layout.Root,
            ["portable"] = layout.IsPortable,
            ["timestamp"] = DateTimeOffset.Now.ToString("o"),
            ["checks"] = new JsonArray(checks.Select(c => (JsonNode)new JsonObject
            {
                ["id"] = c.Id,
                ["status"] = c.Status,
                ["detail"] = c.Detail,
                ["ms"] = c.Ms,
            }).ToArray()),
        };
        string json = report.ToJsonString(new JsonSerializerOptions
        {
            WriteIndented = true,
            Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        });

        try
        {
            Directory.CreateDirectory(layout.LogsDir);
            File.WriteAllText(Path.Combine(layout.LogsDir, "selftest.json"), json, new UTF8Encoding(false));
        }
        catch
        {
            /* data\ não gravável: já consta no relatório do stdout */
        }

        try
        {
            using var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
            stdout.WriteLine(json);
        }
        catch
        {
            /* sem console */
        }
        return ok ? 0 : 1;
    }

    private static Check Tool(string id, string exe, string[] args, Dictionary<string, string> env, TimeSpan timeout, bool parseJson = false)
    {
        var sw = Stopwatch.StartNew();
        if (!File.Exists(exe)) return new Check(id, "fail", $"não encontrado: {exe}", 0);
        try
        {
            var psi = new ProcessStartInfo(exe)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
                WorkingDirectory = Path.GetDirectoryName(exe)!,
            };
            foreach (string a in args) psi.ArgumentList.Add(a);
            foreach (var (k, v) in env) psi.Environment[k] = v;

            using var p = Process.Start(psi)!;
            var stdoutTask = p.StandardOutput.ReadToEndAsync();
            var stderrTask = p.StandardError.ReadToEndAsync();
            if (!p.WaitForExit((int)timeout.TotalMilliseconds))
            {
                try { p.Kill(true); } catch { /* já saiu */ }
                return new Check(id, "fail", $"sem resposta em {timeout.TotalSeconds:0} s", sw.ElapsedMilliseconds);
            }
            string stdout = stdoutTask.Result.Trim();
            string stderr = stderrTask.Result.Trim();
            if (p.ExitCode != 0)
            {
                return new Check(id, "fail", $"código {p.ExitCode}: {FirstLine(stderr.Length > 0 ? stderr : stdout)}", sw.ElapsedMilliseconds);
            }
            if (parseJson)
            {
                using var doc = JsonDocument.Parse(stdout);
                string device = doc.RootElement.TryGetProperty("accelerator_detected", out var acc) ? acc.ToString() : "?";
                return new Check(id, "ok", $"relatório JSON válido (acelerador {device})", sw.ElapsedMilliseconds);
            }
            return new Check(id, "ok", FirstLine(stdout), sw.ElapsedMilliseconds);
        }
        catch (Exception ex)
        {
            return new Check(id, "fail", ex.Message, sw.ElapsedMilliseconds);
        }
    }

    /// <summary>O próprio Karaoke.exe mic-monitor precisa responder "ready" (não abre áudio).</summary>
    private static Check MicMonitorCheck(string selfExe)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            var psi = new ProcessStartInfo(selfExe)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
            };
            psi.ArgumentList.Add("mic-monitor");
            using var p = Process.Start(psi)!;
            _ = p.StandardError.ReadToEndAsync();
            var line = p.StandardOutput.ReadLineAsync();
            if (!line.Wait(TimeSpan.FromSeconds(15)) || line.Result is null)
            {
                try { p.Kill(true); } catch { /* já saiu */ }
                return new Check("mic_monitor", "fail", "não emitiu \"ready\"", sw.ElapsedMilliseconds);
            }
            p.StandardInput.WriteLine("{\"cmd\":\"quit\"}");
            p.StandardInput.Close();
            if (!p.WaitForExit(5000)) p.Kill(true);
            using var doc = JsonDocument.Parse(line.Result);
            bool ready = doc.RootElement.TryGetProperty("event", out var ev) && ev.GetString() == "ready";
            return new Check("mic_monitor", ready ? "ok" : "fail", line.Result, sw.ElapsedMilliseconds);
        }
        catch (Exception ex)
        {
            return new Check("mic_monitor", "fail", ex.Message, sw.ElapsedMilliseconds);
        }
    }

    /// <summary>Sobe o backend numa porta livre, chama /api/health e encerra.</summary>
    private static IEnumerable<Check> BackendChecks(PortableLayout layout)
    {
        var results = new List<Check>();
        var sw = Stopwatch.StartNew();
        using var backend = new BackendProcess(layout, BackendProcess.FreePort(), "selftest-backend.log");
        try
        {
            backend.Start();
            bool ready = backend.WaitReadyAsync(TimeSpan.FromSeconds(60)).GetAwaiter().GetResult();
            results.Add(new Check("backend_start", ready ? "ok" : "fail",
                ready ? backend.BaseUrl : $"não respondeu; últimas linhas: {backend.Tail()}", sw.ElapsedMilliseconds));
            if (!ready) return results;

            sw.Restart();
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(180) };
            string body = http.GetStringAsync($"{backend.BaseUrl}/api/health").GetAwaiter().GetResult();
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            string status = root.TryGetProperty("status", out var s) ? s.GetString() ?? "?" : "?";
            string mode = root.TryGetProperty("mode", out var m) ? m.GetString() ?? "?" : "?";
            bool mic = root.TryGetProperty("mic_monitor", out var mm) && mm.ValueKind == JsonValueKind.True;
            // Sem worker (variante player) o doctor fica "degraded" por definição.
            bool healthOk = mode == "portable" && (status == "ok" || !layout.HasWorker);
            results.Add(new Check("backend_health", healthOk ? "ok" : "fail",
                $"status={status} mode={mode} mic_monitor={mic.ToString().ToLowerInvariant()}", sw.ElapsedMilliseconds));
        }
        catch (Exception ex)
        {
            results.Add(new Check("backend_health", "fail", ex.Message, sw.ElapsedMilliseconds));
        }
        finally
        {
            backend.Stop(TimeSpan.FromSeconds(5));
        }
        return results;
    }

    private static string FirstLine(string text)
    {
        string line = text.Split('\n', 2)[0].Trim();
        return line.Length > 300 ? line[..300] : line;
    }

    /// <summary>WinExe não tem console: rodando num terminal sem redirecionar, escreve no do pai.</summary>
    private static void AttachParentConsoleIfNeeded()
    {
        IntPtr handle = GetStdHandle(-11);
        if (handle == IntPtr.Zero || handle == new IntPtr(-1)) AttachConsole(-1);
    }

    [DllImport("kernel32.dll")]
    private static extern bool AttachConsole(int dwProcessId);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int nStdHandle);
}
