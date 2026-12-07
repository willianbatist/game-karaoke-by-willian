using System.Runtime.InteropServices;

namespace Karaoke.Native.MicMonitor;

internal enum StreamKind { Capture, Render, Loopback }

/// <summary>
/// Um fluxo WASAPI em modo COMPARTILHADO (o navegador e a música continuam usando os mesmos
/// dispositivos). Usa IAudioClient3.InitializeSharedAudioStream com o MENOR período que o
/// motor de áudio/driver aceita; cai para o período atual se o motor estiver travado por outro
/// app, e para o Initialize clássico se o driver não suportar períodos curtos.
/// </summary>
internal sealed class WasapiStream : IDisposable
{
    private static readonly Guid AudioSession = Guid.Empty;

    public StreamKind Kind { get; }
    public string DeviceLabel { get; }
    public AudioFormat Format { get; }
    public uint PeriodFrames { get; }
    public uint MinPeriodFrames { get; }
    public uint DefaultPeriodFrames { get; }
    public uint BufferFrames { get; }
    public bool Raw { get; }
    public string InitMode { get; }
    public IntPtr EventHandle { get; }

    private IAudioClient3 _client;
    private readonly IAudioCaptureClient? _capture;
    private readonly IAudioRenderClient? _render;
    private readonly IMMDevice _device;

    public WasapiStream(string deviceId, StreamKind kind, bool tryRaw, bool lowestPeriod = true)
    {
        Kind = kind;
        _device = DeviceCatalog.Open(deviceId);
        DeviceLabel = DeviceCatalog.FriendlyName(_device) ?? deviceId;

        // RAW pode não ser aceito pelo driver: tenta e, se falhar, recria sem RAW.
        (IAudioClient3, AudioFormat, uint, uint, uint, string)? created = null;
        if (tryRaw && kind != StreamKind.Loopback)
        {
            try
            {
                created = Create(kind, raw: true, lowestPeriod);
                Raw = true;
            }
            catch (AudioException ex) when (ex.Code != "ACCESS_DENIED")
            {
                // segue sem RAW
            }
        }
        (_client, Format, PeriodFrames, MinPeriodFrames, DefaultPeriodFrames, InitMode) =
            created ?? Create(kind, raw: false, lowestPeriod);

        Hr.Check(_client.GetBufferSize(out uint bufferFrames), "GetBufferSize");
        BufferFrames = bufferFrames;

        if (kind != StreamKind.Loopback)
        {
            EventHandle = NativeMethods.CreateEvent(IntPtr.Zero, false, false, IntPtr.Zero);
            Hr.Check(_client.SetEventHandle(EventHandle), "SetEventHandle");
        }

        if (kind == StreamKind.Render)
        {
            var iid = CoreAudioIids.AudioRenderClient;
            Hr.Check(_client.GetService(ref iid, out object svc), "GetService(render)", "OUTPUT_FAILED");
            _render = (IAudioRenderClient)svc;
        }
        else
        {
            var iid = CoreAudioIids.AudioCaptureClient;
            Hr.Check(_client.GetService(ref iid, out object svc), "GetService(capture)");
            _capture = (IAudioCaptureClient)svc;
        }
    }

    private (IAudioClient3, AudioFormat, uint, uint, uint, string) Create(StreamKind kind, bool raw, bool lowestPeriod)
    {
        var iid = CoreAudioIids.AudioClient3;
        Hr.Check(_device.Activate(ref iid, CoreAudioIids.ClsCtxAll, IntPtr.Zero, out object obj), "Activate(IAudioClient3)",
            kind == StreamKind.Render ? "OUTPUT_FAILED" : "GRAPH_FAILED");
        var client = (IAudioClient3)obj;
        AudioFormat? format = null;
        try
        {
            Hr.Check(client.GetMixFormat(out IntPtr mix), "GetMixFormat");
            format = new AudioFormat(mix);

            if (kind != StreamKind.Loopback)
            {
                var props = new AudioClientProperties
                {
                    cbSize = (uint)Marshal.SizeOf<AudioClientProperties>(),
                    bIsOffload = 0,
                    eCategory = AudioStreamCategory.Media,
                    Options = raw ? 1u : 0u,
                };
                Hr.Check(client.SetClientProperties(ref props), "SetClientProperties");
            }

            if (kind == StreamKind.Loopback)
            {
                // Loopback (só para medição): tenta o menor período (carimbos de tempo mais finos);
                // se o Windows não aceitar loopback com IAudioClient3, usa o Initialize clássico.
                if (lowestPeriod &&
                    client.GetSharedModeEnginePeriod(format.Pointer, out _, out _, out uint lmin, out _) >= 0 &&
                    client.InitializeSharedAudioStream(AudClnt.StreamFlagsLoopback, lmin, format.Pointer, IntPtr.Zero) >= 0)
                {
                    return (client, format, lmin, lmin, 0, "loopback-lowlatency");
                }
                Hr.Check(client.Initialize(AudClnt.ShareModeShared, AudClnt.StreamFlagsLoopback, 200_000, 0, format.Pointer, IntPtr.Zero),
                    "Initialize(loopback)");
                return (client, format, 0, 0, 0, "loopback");
            }

            uint flags = AudClnt.StreamFlagsEventCallback;
            int hr = client.GetSharedModeEnginePeriod(format.Pointer, out uint def, out uint fund, out uint min, out uint max);
            if (hr >= 0)
            {
                uint wanted = lowestPeriod ? min : def;
                hr = client.InitializeSharedAudioStream(flags, wanted, format.Pointer, IntPtr.Zero);
                if (hr == AudClnt.E_EnginePeriodicityLocked)
                {
                    // Outro app já fixou o período do motor neste dispositivo: usa o período atual
                    Hr.Check(client.GetCurrentSharedModeEnginePeriod(out IntPtr curFmt, out uint current), "GetCurrentSharedModeEnginePeriod");
                    NativeMethods.CoTaskMemFree(curFmt);
                    Hr.Check(client.InitializeSharedAudioStream(flags, current, format.Pointer, IntPtr.Zero), "InitializeSharedAudioStream(locked)");
                    return (client, format, current, min, def, "shared-locked");
                }
                Hr.Check(hr, "InitializeSharedAudioStream", kind == StreamKind.Render ? "OUTPUT_FAILED" : "GRAPH_FAILED");
                Hr.Check(client.GetCurrentSharedModeEnginePeriod(out IntPtr fmt2, out uint actual), "GetCurrentSharedModeEnginePeriod");
                NativeMethods.CoTaskMemFree(fmt2);
                _ = fund; _ = max;
                return (client, format, actual, min, def, "shared-lowlatency");
            }

            // Driver sem suporte a períodos variáveis: modo compartilhado clássico (período padrão, ~10 ms)
            Hr.Check(client.Initialize(AudClnt.ShareModeShared, flags, 0, 0, format.Pointer, IntPtr.Zero), "Initialize",
                kind == StreamKind.Render ? "OUTPUT_FAILED" : "GRAPH_FAILED");
            Hr.Check(client.GetDevicePeriod(out long defPeriod, out _), "GetDevicePeriod");
            uint frames = (uint)(defPeriod * format.SampleRate / 10_000_000);
            return (client, format, frames, frames, frames, "shared-classic");
        }
        catch
        {
            format?.Dispose();
            Marshal.ReleaseComObject(client);
            throw;
        }
    }

    public double FramesToMs(double frames) => frames * 1000.0 / Format.SampleRate;

    public long StreamLatencyHns()
    {
        return _client.GetStreamLatency(out long latency) >= 0 ? latency : 0;
    }

    public void Start() => Hr.Check(_client.Start(), "Start", Kind == StreamKind.Render ? "OUTPUT_FAILED" : "GRAPH_FAILED");

    public void Stop()
    {
        try { _client.Stop(); } catch { /* encerrando */ }
    }

    public uint Padding()
    {
        Hr.Check(_client.GetCurrentPadding(out uint padding), "GetCurrentPadding", "OUTPUT_FAILED");
        return padding;
    }

    public int NextPacketSize(out uint frames) => _capture!.GetNextPacketSize(out frames);

    public int GetCaptureBuffer(out IntPtr data, out uint frames, out uint flags, out ulong qpc)
        => _capture!.GetBuffer(out data, out frames, out flags, out _, out qpc);

    public int ReleaseCaptureBuffer(uint frames) => _capture!.ReleaseBuffer(frames);

    public IntPtr GetRenderBuffer(uint frames)
    {
        Hr.Check(_render!.GetBuffer(frames, out IntPtr data), "IAudioRenderClient.GetBuffer", "OUTPUT_FAILED");
        return data;
    }

    public void ReleaseRenderBuffer(uint frames, bool silent = false)
        => Hr.Check(_render!.ReleaseBuffer(frames, silent ? AudClnt.BufferFlagsSilent : 0), "IAudioRenderClient.ReleaseBuffer", "OUTPUT_FAILED");

    public void Dispose()
    {
        Stop();
        if (_capture != null) Marshal.ReleaseComObject(_capture);
        if (_render != null) Marshal.ReleaseComObject(_render);
        Marshal.ReleaseComObject(_client);
        Marshal.ReleaseComObject(_device);
        if (EventHandle != IntPtr.Zero) NativeMethods.CloseHandle(EventHandle);
        Format.Dispose();
    }
}
