using System.Diagnostics;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;

namespace Karaoke.Native.Launcher;

/// <summary>
/// runtime\node.exe app\backend\server.js dentro de um Job Object (FASE_5 §6.1, passos 5 e 6).
/// stdout/stderr vão para data\logs\backend.log (os 3 últimos são mantidos). Fechar o stdin pede
/// ao backend uma saída limpa (KARAOKE_STDIN_LIFELINE); o Job Object garante o resto.
/// </summary>
internal sealed class BackendProcess : IDisposable
{
    private readonly PortableLayout _layout;
    private readonly int _port;
    private readonly JobObject _job = new();
    private readonly object _logGate = new();
    private readonly Queue<string> _tail = new();
    private StreamWriter? _log;
    private Process? _process;
    private volatile bool _stopping;

    public event Action<int>? ExitedUnexpectedly;

    public BackendProcess(PortableLayout layout, int port, string logName = "backend.log")
    {
        _layout = layout;
        _port = port;
        LogPath = Path.Combine(layout.LogsDir, logName);
    }

    public string LogPath { get; }
    public string BaseUrl => $"http://127.0.0.1:{_port}";
    public bool HasExited => _process is null || _process.HasExited;

    /// <summary>Últimas linhas do log (para a janela de erro).</summary>
    public string Tail()
    {
        lock (_logGate) return string.Join(Environment.NewLine, _tail);
    }

    public void Start()
    {
        LauncherLog.Rotate(LogPath);
        _log = new StreamWriter(new FileStream(LogPath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false))
        {
            AutoFlush = true,
        };

        var psi = new ProcessStartInfo(_layout.NodeExe)
        {
            WorkingDirectory = _layout.AppDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.ArgumentList.Add(_layout.ServerScript);
        foreach (var (key, value) in _layout.BackendEnvironment(_port)) psi.Environment[key] = value;

        var process = new Process { StartInfo = psi, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, e) => AppendLog(e.Data);
        process.ErrorDataReceived += (_, e) => AppendLog(e.Data);
        process.Exited += (_, _) => OnExited();

        process.Start();
        _process = process;
        try
        {
            _job.Assign(process);
        }
        catch (Exception ex)
        {
            // Sem o job, Sair ainda encerra o node (stdin + Kill), mas um launcher morto à força não.
            LauncherLog.Write($"Aviso: não consegui pôr o backend no Job Object: {ex.Message}");
        }
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        LauncherLog.Write($"backend iniciado (pid {process.Id}) em {BaseUrl}");
    }

    /// <summary>Espera o backend responder em GET /api/config (barato; o /api/health roda o doctor do worker).</summary>
    public async Task<bool> WaitReadyAsync(TimeSpan timeout, CancellationToken ct = default)
    {
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline && !ct.IsCancellationRequested)
        {
            if (HasExited) return false;
            try
            {
                using var res = await http.GetAsync($"{BaseUrl}/api/config", ct);
                if (res.IsSuccessStatusCode) return true;
            }
            catch (Exception) when (!ct.IsCancellationRequested)
            {
                /* ainda subindo */
            }
            await Task.Delay(250, ct);
        }
        return false;
    }

    /// <summary>Saída limpa: fecha o stdin, espera até <paramref name="grace"/> e então encerra o job.</summary>
    public void Stop(TimeSpan grace)
    {
        _stopping = true;
        var process = _process;
        if (process is not null && !process.HasExited)
        {
            try
            {
                process.StandardInput.Close();
            }
            catch
            {
                /* já fechado */
            }
            if (!process.WaitForExit((int)grace.TotalMilliseconds))
            {
                LauncherLog.Write("backend não saiu sozinho a tempo; encerrando o Job Object.");
            }
        }
        _job.Terminate(); // worker/mic-monitor que tenham sobrado
    }

    private void OnExited()
    {
        int code = -1;
        try
        {
            code = _process?.ExitCode ?? -1;
        }
        catch
        {
            /* sem código */
        }
        LauncherLog.Write($"backend encerrou (código {code}).");
        if (!_stopping) ExitedUnexpectedly?.Invoke(code);
    }

    private void AppendLog(string? line)
    {
        if (line is null) return;
        lock (_logGate)
        {
            try
            {
                _log?.WriteLine(line);
            }
            catch
            {
                /* pendrive removido / disco cheio */
            }
            _tail.Enqueue(line);
            while (_tail.Count > 25) _tail.Dequeue();
        }
    }

    public void Dispose()
    {
        _job.Dispose();
        _process?.Dispose();
        lock (_logGate)
        {
            _log?.Dispose();
            _log = null;
        }
    }

    /// <summary>
    /// A porta já está ocupada em 127.0.0.1? Testa o bind (instantâneo), que é exatamente o que o
    /// backend vai precisar fazer; um connect numa porta fechada demora no Windows.
    /// </summary>
    public static bool IsPortInUse(int port)
    {
        var listener = new TcpListener(System.Net.IPAddress.Loopback, port) { ExclusiveAddressUse = true };
        try
        {
            listener.Start();
            return false;
        }
        catch (SocketException)
        {
            return true;
        }
        finally
        {
            listener.Stop();
        }
    }

    /// <summary>Uma porta livre qualquer (selftest não disputa a porta do jogo).</summary>
    public static int FreePort()
    {
        var listener = new TcpListener(System.Net.IPAddress.Loopback, 0);
        listener.Start();
        int port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
        listener.Stop();
        return port;
    }
}
