using Windows.Devices.Enumeration;
using Windows.Media;
using Windows.Media.Audio;
using Windows.Media.Capture;
using Windows.Media.Devices;
using Windows.Media.Render;

namespace Karaoke.Native.MicMonitor;

/// <summary>
/// Motor de reserva: o mesmo caminho do protótipo MicParaCaixa (AudioGraph com
/// QuantumSizeSelectionMode.LowestLatency, tentativa em RAW e categoria Media para não abaixar a
/// música). Usado quando o WASAPI direto falha ou quando pedido com engine "audiograph".
/// </summary>
internal sealed class AudioGraphMonitorEngine : IMonitorEngine
{
    public event Action<AudioException>? Faulted;

    private AudioGraph? _graph;
    private AudioDeviceInputNode? _input;
    private float _gain = 1f;

    public MonitorStartInfo Start(MonitorOptions options)
    {
        var inputs = DeviceInformation.FindAllAsync(MediaDevice.GetAudioCaptureSelector()).AsTask().GetAwaiter().GetResult().ToList();
        var outputs = DeviceInformation.FindAllAsync(MediaDevice.GetAudioRenderSelector()).AsTask().GetAwaiter().GetResult().ToList();
        var mic = Pick(inputs, options.InputLabel, MediaDevice.GetDefaultAudioCaptureId(AudioDeviceRole.Default), "microfone");
        var output = Pick(outputs, options.OutputLabel, MediaDevice.GetDefaultAudioRenderId(AudioDeviceRole.Default), "saída de áudio");

        string mode = "raw";
        _graph = options.TryRaw ? CreateGraph(output, AudioProcessing.Raw) : null;
        if (_graph == null)
        {
            _graph = CreateGraph(output, AudioProcessing.Default);
            mode = "padrão";
        }
        if (_graph == null)
            throw new AudioException("OUTPUT_FAILED", $"Não consegui iniciar o áudio na saída \"{output.Name}\".");

        _graph.UnrecoverableErrorOccurred += (_, args) =>
            Faulted?.Invoke(new AudioException("DEVICE_LOST", $"AudioGraph parou: {args.Error}."));

        var outNode = _graph.CreateDeviceOutputNodeAsync().AsTask().GetAwaiter().GetResult();
        if (outNode.Status != AudioDeviceNodeCreationStatus.Success)
            throw new AudioException("OUTPUT_FAILED", $"Erro ao abrir a saída: {outNode.Status}.");

        var inNode = _graph.CreateDeviceInputNodeAsync(MediaCategory.Media, _graph.EncodingProperties, mic).AsTask().GetAwaiter().GetResult();
        if (inNode.Status != AudioDeviceNodeCreationStatus.Success)
        {
            if (inNode.Status == AudioDeviceNodeCreationStatus.AccessDenied)
                throw new AudioException("ACCESS_DENIED", "O Windows bloqueou o acesso ao microfone.");
            throw new AudioException("GRAPH_FAILED", $"Erro ao abrir o microfone: {inNode.Status}.");
        }

        _input = inNode.DeviceInputNode;
        _input.OutgoingGain = _gain = options.Gain;
        _input.AddOutgoingConnection(outNode.DeviceOutputNode);
        _graph.Start();

        double rate = _graph.EncodingProperties.SampleRate;
        return new MonitorStartInfo(
            Engine: "audiograph",
            Mode: mode,
            Input: mic.Name,
            Output: output.Name,
            SampleRate: (int)rate,
            InputSampleRate: (int)rate,
            PeriodMs: Math.Round(_graph.SamplesPerQuantum * 1000.0 / rate, 2),
            LatencyMs: Math.Round(_graph.LatencyInSamples * 1000.0 / rate, 2),
            Details: new()
            {
                ["quantum_samples"] = _graph.SamplesPerQuantum,
                ["graph_latency_samples"] = _graph.LatencyInSamples,
            });
    }

    private static DeviceInformation Pick(List<DeviceInformation> list, string? label, string defaultId, string kind)
    {
        if (list.Count == 0) throw new AudioException("DEVICE_NOT_FOUND", $"Nenhum dispositivo de {kind} ativo.");
        if (string.IsNullOrWhiteSpace(label))
            return list.FirstOrDefault(d => d.Id == defaultId) ?? list[0];
        int i = DeviceCatalog.MatchLabel(list.Select(d => d.Name).ToList(), label);
        if (i < 0) throw new AudioException("DEVICE_NOT_FOUND", $"Não encontrei o dispositivo de {kind} \"{label}\".");
        return list[i];
    }

    private static AudioGraph? CreateGraph(DeviceInformation output, AudioProcessing processing)
    {
        try
        {
            var settings = new AudioGraphSettings(AudioRenderCategory.Media)
            {
                QuantumSizeSelectionMode = QuantumSizeSelectionMode.LowestLatency,
                PrimaryRenderDevice = output,
                DesiredRenderDeviceAudioProcessing = processing,
            };
            var result = AudioGraph.CreateAsync(settings).AsTask().GetAwaiter().GetResult();
            return result.Status == AudioGraphCreationStatus.Success ? result.Graph : null;
        }
        catch
        {
            return null;
        }
    }

    public void SetGain(float gain)
    {
        _gain = gain;
        if (_input != null) _input.OutgoingGain = gain;
    }

    public Dictionary<string, object?> Status() => new()
    {
        ["engine"] = "audiograph",
        ["latency_ms"] = _graph == null ? null : Math.Round(_graph.LatencyInSamples * 1000.0 / _graph.EncodingProperties.SampleRate, 2),
        ["gain"] = _gain,
    };

    public void Stop()
    {
        try { _graph?.Stop(); } catch { /* encerrando */ }
        _graph?.Dispose();
        _graph = null;
        _input = null;
    }

    public void Dispose() => Stop();
}
