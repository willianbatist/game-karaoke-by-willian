namespace Karaoke.Native.MicMonitor;

/// <summary>Parâmetros de início vindos do comando "start".</summary>
internal sealed record MonitorOptions(string? InputLabel, string? OutputLabel, float Gain, bool TryRaw);

/// <summary>Resultado de um "start" bem-sucedido (vira o evento "started").</summary>
internal sealed record MonitorStartInfo(
    string Engine,
    string Mode,
    string Input,
    string Output,
    int SampleRate,
    int InputSampleRate,
    double PeriodMs,
    double LatencyMs,
    Dictionary<string, object?> Details);

internal interface IMonitorEngine : IDisposable
{
    MonitorStartInfo Start(MonitorOptions options);
    void SetGain(float gain);
    Dictionary<string, object?> Status();
    void Stop();

    /// <summary>Erro assíncrono depois do início (ex.: dispositivo desconectado).</summary>
    event Action<AudioException>? Faulted;
}
