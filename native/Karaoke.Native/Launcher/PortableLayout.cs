using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Karaoke.Native.Launcher;

/// <summary>
/// Pastas da versão portátil (FASE_5 §4) e o contrato de ambiente KARAOKE_* (§5) que o launcher
/// entrega ao backend. A raiz é a pasta do próprio Karaoke.exe.
/// </summary>
internal sealed class PortableLayout
{
    public const int DefaultPort = 37800;

    public string Root { get; }
    public bool IsPortable { get; }
    public string DataDir { get; }
    public string CacheDir => Path.Combine(DataDir, "cache");
    public string LogsDir => Path.Combine(DataDir, "logs");
    public string AppDir => Path.Combine(Root, "app");
    public string ServerScript => Path.Combine(AppDir, "backend", "server.js");
    public string NodeExe => Path.Combine(Root, "runtime", "node.exe");
    public string WorkerDir => Path.Combine(Root, "worker");
    public string WorkerExe => Path.Combine(WorkerDir, "karaoke-worker.exe");
    public string ModelsDir => Path.Combine(WorkerDir, "models");
    public string BinDir => Path.Combine(Root, "bin");
    public string FfmpegExe => Path.Combine(BinDir, "ffmpeg.exe");
    public string FfprobeExe => Path.Combine(BinDir, "ffprobe.exe");
    public string YtDlpExe => Path.Combine(BinDir, "yt-dlp.exe");
    public string OverrideFile => Path.Combine(DataDir, "config.override.json");
    public string SelfExe { get; }

    /// <summary>Temporários fora do pendrive: %TEMP%\karaoke-&lt;hash da raiz&gt; (§5).</summary>
    public string TempDir { get; }

    /// <summary>Variante "player" do build (T5.7) não leva o worker: só toca músicas prontas.</summary>
    public bool HasWorker => File.Exists(WorkerExe);

    private PortableLayout(string root, string selfExe)
    {
        Root = root;
        SelfExe = selfExe;
        IsPortable = File.Exists(Path.Combine(root, "portable.flag"));
        DataDir = IsPortable
            ? Path.Combine(root, "data")
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "KaraokeByWillian");

        string hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(root.ToLowerInvariant())))[..10].ToLowerInvariant();
        TempDir = Path.Combine(Path.GetTempPath(), $"karaoke-{hash}");
    }

    public static PortableLayout Detect()
    {
        string selfExe = Environment.ProcessPath ?? Path.Combine(AppContext.BaseDirectory, "Karaoke.exe");
        string root = Path.GetFullPath(Path.GetDirectoryName(selfExe) ?? AppContext.BaseDirectory);
        return new PortableLayout(root.TrimEnd(Path.DirectorySeparatorChar), selfExe);
    }

    /// <summary>Arquivos sem os quais o backend não sobe (o worker é opcional: variante player).</summary>
    public List<string> MissingEssentials()
    {
        var missing = new List<string>();
        foreach (string path in new[] { NodeExe, ServerScript, Path.Combine(AppDir, "frontend", "index.html"), Path.Combine(AppDir, "config", "default.json") })
        {
            if (!File.Exists(path)) missing.Add(Path.GetRelativePath(Root, path));
        }
        return missing;
    }

    /// <summary>Cria data\ e logs\ e confirma que dá para gravar (pendrive travado contra escrita).</summary>
    public string? EnsureWritableData()
    {
        try
        {
            Directory.CreateDirectory(DataDir);
            Directory.CreateDirectory(LogsDir);
            string probe = Path.Combine(DataDir, $".write-test-{Environment.ProcessId}");
            File.WriteAllText(probe, "ok");
            File.Delete(probe);
            return null;
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
    }

    /// <summary>Porta e opções do launcher em data\config.override.json (ausente/ inválido → padrão).</summary>
    public LauncherSettings ReadSettings()
    {
        var settings = new LauncherSettings(DefaultPort, true);
        try
        {
            if (!File.Exists(OverrideFile)) return settings;
            using var doc = JsonDocument.Parse(File.ReadAllText(OverrideFile),
                new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
            var root = doc.RootElement;
            int port = settings.Port;
            bool appWindow = settings.AppWindow;
            if (root.TryGetProperty("server", out var server) && server.TryGetProperty("port", out var p)
                && p.TryGetInt32(out int value) && value is > 0 and < 65536)
            {
                port = value;
            }
            if (root.TryGetProperty("launcher", out var launcher) && launcher.TryGetProperty("app_window", out var aw)
                && aw.ValueKind is JsonValueKind.True or JsonValueKind.False)
            {
                appWindow = aw.GetBoolean();
            }
            return new LauncherSettings(port, appWindow);
        }
        catch (Exception ex)
        {
            LauncherLog.Write($"config.override.json inválido ({ex.Message}); usando padrões.");
            return settings;
        }
    }

    /// <summary>Contrato de ambiente (§5) para o backend e, por herança, para o worker.</summary>
    public Dictionary<string, string> BackendEnvironment(int port)
    {
        Directory.CreateDirectory(TempDir);
        return new Dictionary<string, string>
        {
            ["KARAOKE_MODE"] = "portable",
            ["KARAOKE_APP_DIR"] = AppDir,
            ["KARAOKE_DATA_DIR"] = DataDir,
            ["KARAOKE_CACHE_DIR"] = CacheDir,
            ["KARAOKE_WORKER_DIR"] = WorkerDir,
            ["KARAOKE_WORKER_CMD"] = WorkerExe,
            ["KARAOKE_MODELS_DIR"] = ModelsDir,
            ["KARAOKE_YTDLP"] = YtDlpExe,
            ["KARAOKE_FFMPEG"] = FfmpegExe,
            ["KARAOKE_FFPROBE"] = FfprobeExe,
            ["KARAOKE_NODE"] = NodeExe,
            ["KARAOKE_TEMP_DIR"] = TempDir,
            ["KARAOKE_MIC_MONITOR_CMD"] = SelfExe,
            ["KARAOKE_PORT"] = port.ToString(),
            // O backend encerra sozinho quando o launcher fecha o stdin (saída limpa antes do Job Object).
            ["KARAOKE_STDIN_LIFELINE"] = "1",
        };
    }
}

internal sealed record LauncherSettings(int Port, bool AppWindow);
