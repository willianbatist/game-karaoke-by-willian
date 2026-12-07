using System.Diagnostics;

namespace Karaoke.Native.MicMonitor;

/// <summary>
/// Retorno do microfone com WASAPI direto (motor padrão).
///
/// Caminho de menor latência possível SEM modo exclusivo (o exclusivo impediria o Chrome de
/// capturar o mesmo microfone e a música de tocar na mesma saída):
///  * IAudioClient3 com o menor período do motor de áudio que cada driver aceita (ex.: saída
///    onboard a 2,67 ms mesmo com um microfone USB preso em 10 ms);
///  * modo RAW (sem efeitos/APOs do Windows, que também atrasam) quando o driver aceita;
///  * uma thread em MMCSS "Pro Audio" (prioridade alta) acorda pelo evento da captura OU da
///    saída: o pacote do microfone vai para uma fila (FIFO) e a saída é completada na hora,
///    sem esperar o próximo ciclo;
///  * fila adaptativa nos dois sentidos: faltou dado → completa com silêncio (a latência sobe só
///    o necessário); sobra constante (relógios diferentes, rajadas) → descarta o excesso e a
///    latência volta a descer.
/// </summary>
internal sealed class WasapiMonitorEngine : IMonitorEngine
{
    public event Action<AudioException>? Faulted;

    private WasapiStream? _capture;
    private WasapiStream? _render;
    private Thread? _thread;
    private volatile bool _stopRequested;
    private volatile float _gain = 1f;
    private ManualResetEventSlim? _ready;
    private Exception? _startError;

    // Estado do laço (só a thread de áudio escreve)
    private FloatRing _fifo = new(2, 1);
    private int _renderExtra;
    private bool _primed;
    private int _windowMinFifo = int.MaxValue;
    private long _windowStart;

    // Estatísticas (lidas pelo comando "status")
    private long _underruns;
    private long _silenceFrames;
    private long _trimmedFrames;
    private long _captureGlitches;
    private double _captureAgeSumMs;
    private long _captureAgeCount;
    private double _arrivalQueueSumFrames;
    private long _arrivalCount;
    private readonly long _qpcFrequency = QpcFrequency();

    private static long QpcFrequency()
    {
        NativeMethods.QueryPerformanceFrequency(out long f);
        return f;
    }

    public MonitorStartInfo Start(MonitorOptions options)
    {
        var input = DeviceCatalog.Resolve(EDataFlow.Capture, options.InputLabel);
        var output = DeviceCatalog.Resolve(EDataFlow.Render, options.OutputLabel);
        _gain = options.Gain;

        // A criação dos clientes COM e o laço de áudio ficam na mesma thread (MTA)
        _ready = new ManualResetEventSlim(false);
        _thread = new Thread(() => Run(input.Id, output.Id, options.TryRaw))
        {
            IsBackground = true,
            Name = "mic-monitor-wasapi",
            Priority = ThreadPriority.Highest,
        };
        _thread.SetApartmentState(ApartmentState.MTA);
        _thread.Start();
        _ready.Wait();
        if (_startError != null)
        {
            _thread.Join(2000);
            throw _startError is AudioException ae ? ae : new AudioException("GRAPH_FAILED", _startError.Message);
        }

        var c = _capture!;
        var r = _render!;
        return new MonitorStartInfo(
            Engine: "wasapi",
            Mode: c.Raw && r.Raw ? "raw" : (c.Raw || r.Raw ? "raw-parcial" : "padrão"),
            Input: c.DeviceLabel,
            Output: r.DeviceLabel,
            SampleRate: r.Format.SampleRate,
            InputSampleRate: c.Format.SampleRate,
            PeriodMs: Math.Round(r.FramesToMs(r.PeriodFrames), 2),
            LatencyMs: Math.Round(EstimateLatencyMs(), 2),
            Details: new()
            {
                ["capture_period_ms"] = Math.Round(c.FramesToMs(c.PeriodFrames), 2),
                ["capture_min_period_frames"] = c.MinPeriodFrames,
                ["capture_default_period_frames"] = c.DefaultPeriodFrames,
                ["render_period_ms"] = Math.Round(r.FramesToMs(r.PeriodFrames), 2),
                ["render_min_period_frames"] = r.MinPeriodFrames,
                ["render_default_period_frames"] = r.DefaultPeriodFrames,
                ["render_buffer_frames"] = r.BufferFrames,
                ["capture_init"] = c.InitMode,
                ["render_init"] = r.InitMode,
                ["capture_raw"] = c.Raw,
                ["render_raw"] = r.Raw,
                ["input_format"] = c.Format.Describe(),
                ["output_format"] = r.Format.Describe(),
            });
    }

    /// <summary>
    /// Atraso estimado do microfone até o motor de áudio da saída: idade do pacote do microfone
    /// ao chegar (período do driver + repasse do Windows, medido pelo carimbo QPC) + a fila que
    /// já estava à frente dele. Não inclui o caminho fixo motor→placa→caixa (igual para
    /// qualquer motor; `mic-latency` mede o total).
    /// </summary>
    private double EstimateLatencyMs()
    {
        var c = _capture!;
        var r = _render!;
        double captureAge = _captureAgeCount > 0 ? _captureAgeSumMs / _captureAgeCount : c.FramesToMs(c.PeriodFrames);
        double queue = _arrivalCount > 0 ? _arrivalQueueSumFrames / _arrivalCount : r.PeriodFrames;
        return captureAge + r.FramesToMs(queue);
    }

    private void Run(string inputId, string outputId, bool tryRaw)
    {
        IntPtr mmcss = IntPtr.Zero;
        try
        {
            _capture = new WasapiStream(inputId, StreamKind.Capture, tryRaw);
            _render = new WasapiStream(outputId, StreamKind.Render, tryRaw);
            MicMonitorHost.Log(
                $"wasapi: captura {_capture.Format.Describe()} período {_capture.PeriodFrames} (mín {_capture.MinPeriodFrames}) buffer {_capture.BufferFrames} {_capture.InitMode} raw={_capture.Raw} | " +
                $"saída {_render.Format.Describe()} período {_render.PeriodFrames} (mín {_render.MinPeriodFrames}) buffer {_render.BufferFrames} {_render.InitMode} raw={_render.Raw}");

            uint taskIndex = 0;
            mmcss = NativeMethods.AvSetMmThreadCharacteristics("Pro Audio", ref taskIndex);
            if (mmcss != IntPtr.Zero) NativeMethods.AvSetMmThreadPriority(mmcss, 2 /* HIGH */);

            Loop();
        }
        catch (Exception ex)
        {
            if (_ready is { IsSet: false })
            {
                _startError = ex;
                _ready.Set();
            }
            else
            {
                Faulted?.Invoke(ex as AudioException ?? new AudioException("GRAPH_FAILED", ex.Message));
            }
        }
        finally
        {
            if (mmcss != IntPtr.Zero) NativeMethods.AvRevertMmThreadCharacteristics(mmcss);
            _capture?.Stop();
            _render?.Stop();
        }
    }

    private unsafe void Loop()
    {
        var c = _capture!;
        var r = _render!;
        int inCh = c.Format.Channels;
        int outCh = r.Format.Channels;
        var resampler = c.Format.SampleRate == r.Format.SampleRate
            ? null
            : new LinearResampler(inCh, c.Format.SampleRate, r.Format.SampleRate);

        _fifo = new FloatRing(outCh, r.Format.SampleRate); // até 1 s
        var inBuf = new float[Math.Max(c.BufferFrames, 4096) * inCh];
        var rsBuf = new float[Math.Max(c.BufferFrames, 4096) * 2 * inCh];
        var outBuf = new float[Math.Max(c.BufferFrames, 4096) * 2 * outCh];
        var renderTmp = new float[r.BufferFrames * outCh];
        float lastGain = _gain;

        // Saída começa com um período de silêncio para o motor ter o que ler no 1º ciclo
        WriteSilence(r, r.PeriodFrames);
        r.Start();
        c.Start();
        _windowStart = Stopwatch.GetTimestamp();
        _ready!.Set();

        IntPtr* handles = stackalloc IntPtr[2];
        handles[0] = c.EventHandle;
        handles[1] = r.EventHandle;

        while (!_stopRequested)
        {
            uint wait = NativeMethods.WaitForMultipleObjects(2, handles, false, 100);
            if (_stopRequested) break;
            if (wait == NativeMethods.WaitTimeout) continue;

            if (wait == NativeMethods.WaitObject0)
            {
                // Pacote(s) do microfone → FIFO (já convertidos para o formato da saída)
                while (true)
                {
                    Hr.Check(c.NextPacketSize(out uint packet), "GetNextPacketSize");
                    if (packet == 0) break;

                    Hr.Check(c.GetCaptureBuffer(out IntPtr data, out uint frames, out uint flags, out ulong qpc), "IAudioCaptureClient.GetBuffer");
                    int n = (int)frames;
                    // Diagnóstico: "idade" do 1º quadro do pacote ao chegar aqui (QPC em 100 ns)
                    NativeMethods.QueryPerformanceCounter(out long nowTicks);
                    double nowHns = nowTicks * (10_000_000.0 / _qpcFrequency);
                    _captureAgeSumMs += (nowHns - qpc) / 10_000.0;
                    _captureAgeCount++;
                    if (inBuf.Length < n * inCh) inBuf = new float[n * inCh * 2];
                    if ((flags & AudClnt.BufferFlagsSilent) != 0) Array.Clear(inBuf, 0, n * inCh);
                    else c.Format.ReadToFloat(data, n, inBuf);
                    if ((flags & AudClnt.BufferFlagsDataDiscontinuity) != 0 && _primed) Interlocked.Increment(ref _captureGlitches);
                    Hr.Check(c.ReleaseCaptureBuffer(frames), "IAudioCaptureClient.ReleaseBuffer");

                    ReadOnlySpan<float> src = inBuf.AsSpan(0, n * inCh);
                    int outFrames = n;
                    if (resampler != null)
                    {
                        int needed = resampler.MaxOutputFrames(n);
                        if (rsBuf.Length < needed * inCh) rsBuf = new float[needed * inCh * 2];
                        outFrames = resampler.Process(src, n, rsBuf);
                        src = rsBuf.AsSpan(0, outFrames * inCh);
                    }

                    // Canais (mic mono → todos os canais da saída) + ganho com rampa (sem estalos)
                    if (outBuf.Length < outFrames * outCh) outBuf = new float[outFrames * outCh * 2];
                    float target = _gain;
                    float g = lastGain;
                    float dg = outFrames > 0 ? (target - lastGain) / outFrames : 0f;
                    for (int f = 0; f < outFrames; f++)
                    {
                        g += dg;
                        int ib = f * inCh;
                        int ob = f * outCh;
                        for (int ch = 0; ch < outCh; ch++)
                            outBuf[ob + ch] = src[ib + (inCh == 1 ? 0 : ch % inCh)] * g;
                    }
                    lastGain = target;

                    // Atraso acrescentado por este motor = o que já está na fila (FIFO + saída)
                    // quando o pacote chega: cada amostra sai depois de tudo que está à frente.
                    _arrivalQueueSumFrames += _fifo.Count + r.Padding();
                    _arrivalCount++;
                    _fifo.Write(outBuf.AsSpan(0, outFrames * outCh), outFrames);
                }
            }

            // Nos dois casos (dado novo do mic ou ciclo da saída) completa a saída na hora
            ServiceRender(r, renderTmp, outCh);
        }
    }

    private void ServiceRender(WasapiStream r, float[] tmp, int outCh)
    {
        uint period = r.PeriodFrames;
        uint padding = r.Padding();

        if (_primed && padding == 0)
        {
            // A saída esvaziou: houve falha audível. Se ainda havia dado na fila, a thread se
            // atrasou → aumenta a margem do buffer da saída (meio período por vez).
            Interlocked.Increment(ref _underruns);
            if (_fifo.Count > 0 && period + _renderExtra + period / 2 <= r.BufferFrames)
                _renderExtra += (int)Math.Max(1, period / 2);
        }

        int renderTarget = (int)Math.Min(r.BufferFrames, period + (uint)_renderExtra);
        int want = renderTarget - (int)padding;
        if (want > 0)
        {
            int n = Math.Min(want, _fifo.Count);
            if (n > 0)
            {
                _fifo.Read(tmp.AsSpan(0, n * outCh), n);
                IntPtr dst = r.GetRenderBuffer((uint)n);
                r.Format.WriteFromFloat(tmp.AsSpan(0, n * outCh), n, dst);
                r.ReleaseRenderBuffer((uint)n);
                padding += (uint)n;
                _primed = true;
            }

            // Fila vazia e a saída vai ficar sem o mínimo de 1 período: completa com silêncio.
            // O áudio que chegar depois fica atrasado por esse silêncio = a latência sobe só o
            // necessário para este microfone/driver.
            if (_primed && padding < period)
            {
                uint silence = period - padding;
                WriteSilence(r, silence);
                Interlocked.Add(ref _silenceFrames, silence);
                padding += silence;
            }
        }

        // A cada ~1 s: se a FIFO nunca ficou abaixo de ~1 período da saída, a sobra é atraso
        // desnecessário (rajada antiga, relógios diferentes) → descarta o excesso.
        _windowMinFifo = Math.Min(_windowMinFifo, _fifo.Count);
        long now = Stopwatch.GetTimestamp();
        if (now - _windowStart > Stopwatch.Frequency)
        {
            int surplus = _windowMinFifo - (int)period;
            if (_primed && surplus > (int)period)
            {
                _fifo.Discard(surplus);
                Interlocked.Add(ref _trimmedFrames, surplus);
            }
            _windowMinFifo = int.MaxValue;
            _windowStart = now;
        }
    }

    private static void WriteSilence(WasapiStream r, uint frames)
    {
        if (frames == 0) return;
        r.GetRenderBuffer(frames);
        r.ReleaseRenderBuffer(frames, silent: true);
    }

    public void SetGain(float gain) => _gain = gain;

    public Dictionary<string, object?> Status()
    {
        var r = _render;
        return new()
        {
            ["engine"] = "wasapi",
            ["latency_ms"] = r == null ? null : Math.Round(EstimateLatencyMs(), 2),
            ["render_extra_ms"] = r == null ? null : Math.Round(r.FramesToMs(_renderExtra), 2),
            ["underruns"] = Interlocked.Read(ref _underruns),
            ["silence_ms"] = r == null ? null : Math.Round(r.FramesToMs(Interlocked.Read(ref _silenceFrames)), 1),
            ["trimmed_ms"] = r == null ? null : Math.Round(r.FramesToMs(Interlocked.Read(ref _trimmedFrames)), 1),
            ["capture_glitches"] = Interlocked.Read(ref _captureGlitches),
            ["capture_age_ms"] = _captureAgeCount > 0 ? Math.Round(_captureAgeSumMs / _captureAgeCount, 2) : null,
            ["queue_at_arrival_ms"] = r == null || _arrivalCount == 0 ? null : Math.Round(r.FramesToMs(_arrivalQueueSumFrames / _arrivalCount), 2),
            ["gain"] = _gain,
        };
    }

    public void Stop()
    {
        _stopRequested = true;
        if (_thread != null && _thread.IsAlive && !_thread.Join(1000))
            Trace.WriteLine("mic-monitor: thread de áudio não encerrou em 1 s");
        _capture?.Dispose();
        _render?.Dispose();
        _capture = null;
        _render = null;
    }

    public void Dispose() => Stop();
}

/// <summary>Fila circular de quadros float intercalados (só uma thread usa).</summary>
internal sealed class FloatRing(int channels, int capacityFrames)
{
    private readonly float[] _data = new float[channels * capacityFrames];
    private int _readFrame;
    private int _count;

    public int Count => _count;

    public void Write(ReadOnlySpan<float> frames, int n)
    {
        // Estourou a capacidade (1 s): descarta o mais antigo
        if (n > capacityFrames) { frames = frames[((n - capacityFrames) * channels)..]; n = capacityFrames; }
        int overflow = _count + n - capacityFrames;
        if (overflow > 0) Discard(overflow);

        int writeFrame = (_readFrame + _count) % capacityFrames;
        int first = Math.Min(n, capacityFrames - writeFrame);
        frames[..(first * channels)].CopyTo(_data.AsSpan(writeFrame * channels));
        if (n > first) frames[(first * channels)..(n * channels)].CopyTo(_data.AsSpan(0));
        _count += n;
    }

    public void Read(Span<float> destination, int n)
    {
        int first = Math.Min(n, capacityFrames - _readFrame);
        _data.AsSpan(_readFrame * channels, first * channels).CopyTo(destination);
        if (n > first) _data.AsSpan(0, (n - first) * channels).CopyTo(destination[(first * channels)..]);
        Discard(n);
    }

    public void Discard(int n)
    {
        n = Math.Min(n, _count);
        _readFrame = (_readFrame + n) % capacityFrames;
        _count -= n;
    }
}

/// <summary>Conversor linear de taxa de amostragem com estado entre blocos.</summary>
internal sealed class LinearResampler(int channels, int inRate, int outRate)
{
    private readonly double _step = (double)inRate / outRate;
    private double _pos; // posição fracionária no bloco atual (-1 = última amostra do bloco anterior)
    private readonly float[] _last = new float[channels];
    private bool _hasLast;

    public int MaxOutputFrames(int inFrames) => (int)Math.Ceiling((inFrames + 1) / _step) + 2;

    public int Process(ReadOnlySpan<float> input, int inFrames, Span<float> output)
    {
        int produced = 0;
        if (!_hasLast)
        {
            for (int ch = 0; ch < channels; ch++) _last[ch] = inFrames > 0 ? input[ch] : 0f;
            _hasLast = true;
            _pos = 0;
        }
        while (_pos < inFrames - 1)
        {
            int i0 = (int)Math.Floor(_pos);
            double frac = _pos - i0;
            for (int ch = 0; ch < channels; ch++)
            {
                float a = i0 < 0 ? _last[ch] : input[i0 * channels + ch];
                float b = input[(i0 + 1) * channels + ch];
                output[produced * channels + ch] = (float)(a + (b - a) * frac);
            }
            produced++;
            _pos += _step;
        }
        if (inFrames > 0)
        {
            for (int ch = 0; ch < channels; ch++) _last[ch] = input[(inFrames - 1) * channels + ch];
            _pos -= inFrames;
        }
        return produced;
    }
}
