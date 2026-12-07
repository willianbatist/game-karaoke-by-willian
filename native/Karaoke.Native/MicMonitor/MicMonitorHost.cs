using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Karaoke.Native.MicMonitor;

/// <summary>
/// `Karaoke.exe mic-monitor`: processo controlado por JSON Lines (CONTRACTS.md §13).
/// Comandos chegam pelo stdin (um JSON por linha), eventos saem pelo stdout, logs livres no
/// stderr. stdin fechado (backend encerrou) → para o áudio e sai: o retorno nunca fica ligado
/// sem alguém controlando.
/// </summary>
internal static class MicMonitorHost
{
    public const int ProtocolVersion = 1;

    private static readonly object WriteLock = new();
    private static TextWriter _out = TextWriter.Null;
    private static TextWriter _log = TextWriter.Null;
    private static IMonitorEngine? _engine;

    // "id" opcional do comando em processamento: ecoado nas respostas a ele. Eventos sem "id"
    // são assíncronos (ex.: dispositivo desconectado durante o retorno).
    [ThreadStatic] private static JsonNode? _currentId;

    public static int Run()
    {
        var utf8 = new UTF8Encoding(false);
        _out = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true };
        _log = new StreamWriter(Console.OpenStandardError(), utf8) { AutoFlush = true };
        var input = new StreamReader(Console.OpenStandardInput(), utf8);

        Emit(new() { ["event"] = "ready", ["protocol_version"] = ProtocolVersion, ["engines"] = new JsonArray("wasapi", "audiograph") });

        string? line;
        while ((line = input.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonObject? cmd;
            try
            {
                cmd = JsonNode.Parse(line) as JsonObject;
            }
            catch (JsonException)
            {
                cmd = null;
            }
            if (cmd == null)
            {
                EmitError("BAD_COMMAND", "Linha não é um objeto JSON.");
                continue;
            }

            string name = cmd["cmd"]?.GetValue<string>() ?? "";
            _currentId = cmd["id"]?.DeepClone();
            try
            {
                switch (name)
                {
                    case "list_devices": ListDevices(); break;
                    case "start": Start(cmd); break;
                    case "set_gain": SetGain(cmd); break;
                    case "status": Status(); break;
                    case "stop": StopEngine(emit: true); break;
                    case "quit":
                        StopEngine(emit: _engine != null);
                        return 0;
                    default:
                        EmitError("BAD_COMMAND", $"Comando desconhecido: \"{name}\".");
                        break;
                }
            }
            catch (AudioException ex)
            {
                Log($"{name}: {ex.Code} {ex.Message}");
                EmitError(ex.Code, ex.Message);
            }
            catch (Exception ex)
            {
                Log($"{name}: {ex}");
                EmitError("GRAPH_FAILED", ex.Message);
            }
            finally
            {
                _currentId = null;
            }
        }

        StopEngine(emit: false);
        return 0;
    }

    private static void ListDevices()
    {
        static JsonArray ToJson(List<AudioDeviceInfo> list)
        {
            var arr = new JsonArray();
            foreach (var d in list)
                arr.Add(new JsonObject { ["id"] = d.Id, ["label"] = d.Label, ["default"] = d.IsDefault });
            return arr;
        }
        Emit(new()
        {
            ["event"] = "devices",
            ["inputs"] = ToJson(DeviceCatalog.List(EDataFlow.Capture)),
            ["outputs"] = ToJson(DeviceCatalog.List(EDataFlow.Render)),
        });
    }

    private static void Start(JsonObject cmd)
    {
        StopEngine(emit: false);
        var options = new MonitorOptions(
            InputLabel: cmd["input_label"]?.GetValue<string>(),
            OutputLabel: cmd["output_label"]?.GetValue<string>(),
            Gain: ClampGain(cmd["gain"]),
            TryRaw: cmd["raw"]?.GetValue<bool>() ?? true);
        string engine = cmd["engine"]?.GetValue<string>() ?? "auto";

        string? fallbackReason = null;
        MonitorStartInfo info;
        if (engine == "audiograph")
        {
            info = StartWith(new AudioGraphMonitorEngine(), options);
        }
        else
        {
            try
            {
                info = StartWith(new WasapiMonitorEngine(), options);
            }
            catch (AudioException ex) when (engine == "auto" && ex.Code is not ("ACCESS_DENIED" or "DEVICE_NOT_FOUND"))
            {
                // Driver/dispositivo que o WASAPI direto não aceitou: tenta o caminho do protótipo
                fallbackReason = $"{ex.Code}: {ex.Message}";
                Log($"wasapi falhou, usando audiograph: {fallbackReason}");
                info = StartWith(new AudioGraphMonitorEngine(), options);
            }
        }

        var evt = new JsonObject
        {
            ["event"] = "started",
            ["engine"] = info.Engine,
            ["mode"] = info.Mode,
            ["input"] = info.Input,
            ["output"] = info.Output,
            ["sample_rate"] = info.SampleRate,
            ["input_sample_rate"] = info.InputSampleRate,
            ["period_ms"] = info.PeriodMs,
            ["latency_ms"] = info.LatencyMs,
            ["gain"] = options.Gain,
        };
        if (fallbackReason != null) evt["fallback_reason"] = fallbackReason;
        var details = new JsonObject();
        foreach (var (k, v) in info.Details) details[k] = JsonValue.Create(v);
        evt["details"] = details;
        Emit(evt);
    }

    private static MonitorStartInfo StartWith(IMonitorEngine engine, MonitorOptions options)
    {
        try
        {
            var info = engine.Start(options);
            engine.Faulted += OnFaulted;
            _engine = engine;
            return info;
        }
        catch
        {
            engine.Dispose();
            throw;
        }
    }

    private static void OnFaulted(AudioException ex)
    {
        Log($"falha durante o retorno: {ex.Code} {ex.Message}");
        EmitError(ex.Code, ex.Message);
        // Para fora da thread de áudio (Stop() espera por ela)
        ThreadPool.QueueUserWorkItem(_ => StopEngine(emit: true));
    }

    private static void SetGain(JsonObject cmd)
    {
        float gain = ClampGain(cmd["gain"]);
        _engine?.SetGain(gain);
        Emit(new() { ["event"] = "gain", ["gain"] = gain, ["running"] = _engine != null });
    }

    private static void Status()
    {
        var evt = new JsonObject { ["event"] = "status", ["running"] = _engine != null };
        if (_engine != null)
            foreach (var (k, v) in _engine.Status()) evt[k] = JsonValue.Create(v);
        Emit(evt);
    }

    private static readonly object EngineLock = new();

    private static void StopEngine(bool emit)
    {
        IMonitorEngine? engine;
        lock (EngineLock)
        {
            engine = _engine;
            _engine = null;
        }
        if (engine == null) return;
        engine.Faulted -= OnFaulted;
        engine.Dispose();
        if (emit) Emit(new() { ["event"] = "stopped" });
    }

    /// <summary>Ganho entre 0 e 4 (acima de 1 amplifica; o limite evita estourar a caixa).</summary>
    private static float ClampGain(JsonNode? node)
    {
        double value = 1.0;
        if (node is JsonValue v && v.TryGetValue(out double d) && double.IsFinite(d)) value = d;
        return (float)Math.Clamp(value, 0.0, 4.0);
    }

    private static void Emit(JsonObject payload)
    {
        if (_currentId != null && !payload.ContainsKey("id")) payload["id"] = _currentId.DeepClone();
        string json = payload.ToJsonString();
        lock (WriteLock) _out.WriteLine(json);
    }

    private static void EmitError(string code, string message) =>
        Emit(new() { ["event"] = "error", ["code"] = code, ["message"] = message });

    internal static void Log(string message)
    {
        lock (WriteLock) _log.WriteLine($"{DateTime.Now:HH:mm:ss.fff} mic-monitor: {message}");
    }
}
