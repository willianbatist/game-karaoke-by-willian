using System.Numerics;
using System.Text;
using System.Text.Json.Nodes;

namespace Karaoke.Native.MicMonitor;

/// <summary>
/// `Karaoke.exe mic-latency [--engine wasapi|audiograph|both] [--seconds N] [--input L] [--output L]`
///
/// Mede o atraso REAL do retorno (microfone → saída) de cada motor, sem equipamento externo:
/// com o retorno ligado, grava ao mesmo tempo um segundo fluxo do microfone e a captura
/// "loopback" da saída (o que está indo para a caixa), ambos com carimbo de tempo QPC do motor
/// de áudio. O atraso é o deslocamento do pico da correlação cruzada entre os dois sinais.
/// Não inclui os conversores AD/DA da placa (iguais para qualquer motor). Precisa de algum som
/// no microfone (fale, bata palmas; o ruído de fundo às vezes basta).
/// </summary>
internal static class LatencyProbe
{
    private const double MaxLagMs = 400;

    public static int Run(string[] args)
    {
        string engines = Arg(args, "--engine") ?? "both";
        double seconds = double.TryParse(Arg(args, "--seconds"), System.Globalization.CultureInfo.InvariantCulture, out var s) ? s : 5;
        string? inLabel = Arg(args, "--input");
        string? outLabel = Arg(args, "--output");
        // Ganho baixo por padrão: a correlação não depende do volume e evita microfonia no teste
        float gain = float.TryParse(Arg(args, "--gain"), System.Globalization.CultureInfo.InvariantCulture, out var g) ? g : 0.02f;
        var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };

        var list = engines == "both" ? new[] { "wasapi", "audiograph" } : new[] { engines };
        int exit = 0;
        foreach (var name in list)
        {
            var result = new JsonObject { ["event"] = "latency", ["engine"] = name };
            IMonitorEngine engine = name == "audiograph" ? new AudioGraphMonitorEngine() : new WasapiMonitorEngine();
            try
            {
                var info = engine.Start(new MonitorOptions(inLabel, outLabel, gain, TryRaw: true));
                result["mode"] = info.Mode;
                result["period_ms"] = info.PeriodMs;
                result["reported_latency_ms"] = info.LatencyMs;
                result["input"] = info.Input;
                result["output"] = info.Output;
                Thread.Sleep(800); // estabiliza (buffer adaptativo, motor de áudio)

                var input = DeviceCatalog.Resolve(EDataFlow.Capture, inLabel);
                var output = DeviceCatalog.Resolve(EDataFlow.Render, outLabel);
                var (lagMs, confidence, micRms, loopMode) = Measure(input.Id, output.Id, seconds);
                result["probe_loopback"] = loopMode;
                result["measured_latency_ms"] = lagMs is double l ? Math.Round(l, 2) : null;
                result["confidence"] = Math.Round(confidence, 2);
                result["mic_rms_db"] = Math.Round(20 * Math.Log10(Math.Max(micRms, 1e-9)), 1);
                if (lagMs == null) result["warning"] = "Sinal insuficiente no microfone para medir (fale ou bata palmas durante a medição).";
                foreach (var (k, v) in engine.Status()) result["status_" + k] = JsonValue.Create(v);
            }
            catch (AudioException ex)
            {
                result["error"] = $"{ex.Code}: {ex.Message}";
                exit = 1;
            }
            finally
            {
                engine.Dispose();
            }
            stdout.WriteLine(result.ToJsonString());
        }
        return exit;
    }

    private static (double? lagMs, double confidence, double micRms, string loopMode) Measure(string inputId, string outputId, double seconds)
    {
        using var mic = new WasapiStream(inputId, StreamKind.Capture, tryRaw: true);
        using var loop = new WasapiStream(outputId, StreamKind.Loopback, tryRaw: false);
        int rate = mic.Format.SampleRate;
        var micPackets = new List<(long qpc, float[] mono)>();
        var loopPackets = new List<(long qpc, float[] mono)>();

        mic.Start();
        loop.Start();
        var until = DateTime.UtcNow.AddSeconds(seconds);
        while (DateTime.UtcNow < until)
        {
            Drain(mic, micPackets);
            Drain(loop, loopPackets);
            Thread.Sleep(1);
        }
        mic.Stop();
        loop.Stop();

        if (micPackets.Count == 0 || loopPackets.Count == 0) return (null, 0, 0, loop.InitMode);

        // Grade comum na taxa do microfone, começando no primeiro instante coberto pelos dois
        long t0 = Math.Max(micPackets[0].qpc, loopPackets[0].qpc);
        int length = (int)(seconds * rate);
        var a = Place(micPackets, t0, rate, rate, length);
        var b = Place(loopPackets, t0, loop.Format.SampleRate, rate, length);

        double micRms = Math.Sqrt(a.Sum(x => (double)x * x) / Math.Max(1, a.Length));
        if (micRms < 1e-5) return (null, 0, micRms, loop.InitMode);

        int maxLag = (int)(MaxLagMs * rate / 1000);
        var corr = CrossCorrelate(a, b, maxLag);
        int best = 0;
        double bestVal = double.MinValue, sumAbs = 0;
        for (int lag = 0; lag < corr.Length; lag++)
        {
            sumAbs += Math.Abs(corr[lag]);
            if (corr[lag] > bestVal) { bestVal = corr[lag]; best = lag; }
        }
        double confidence = bestVal / (sumAbs / corr.Length + 1e-12);
        // Refinamento sub-amostra (parábola nos vizinhos do pico)
        double refined = best;
        if (best > 0 && best < corr.Length - 1)
        {
            double y0 = corr[best - 1], y1 = corr[best], y2 = corr[best + 1];
            double denom = y0 - 2 * y1 + y2;
            if (Math.Abs(denom) > 1e-12) refined = best + 0.5 * (y0 - y2) / denom;
        }
        double? lagMs = confidence >= 6 ? refined * 1000.0 / rate : null;
        return (lagMs, confidence, micRms, loop.InitMode);
    }

    private static void Drain(WasapiStream stream, List<(long, float[])> packets)
    {
        int ch = stream.Format.Channels;
        while (stream.NextPacketSize(out uint size) >= 0 && size > 0)
        {
            if (stream.GetCaptureBuffer(out IntPtr data, out uint frames, out uint flags, out ulong qpc) < 0) return;
            var buf = new float[frames * ch];
            if ((flags & AudClnt.BufferFlagsSilent) == 0) stream.Format.ReadToFloat(data, (int)frames, buf);
            stream.ReleaseCaptureBuffer(frames);
            var mono = new float[frames];
            for (int f = 0; f < frames; f++) mono[f] = buf[f * ch]; // canal 0
            packets.Add(((long)qpc, mono));
        }
    }

    /// <summary>Posiciona cada pacote na grade pelo seu carimbo QPC (100 ns), convertendo a taxa.</summary>
    private static float[] Place(List<(long qpc, float[] mono)> packets, long t0, int srcRate, int dstRate, int length)
    {
        var grid = new float[length];
        foreach (var (qpc, mono) in packets)
        {
            for (int i = 0; i < mono.Length; i++)
            {
                double t = (qpc - t0) / 1e7 + (double)i / srcRate;
                int idx = (int)Math.Round(t * dstRate);
                if (idx >= 0 && idx < length) grid[idx] = mono[i];
            }
        }
        return grid;
    }

    /// <summary>corr[lag] = Σ a[t]·b[t+lag], lag ∈ [0, maxLag], via FFT.</summary>
    private static double[] CrossCorrelate(float[] a, float[] b, int maxLag)
    {
        int n = 1;
        while (n < a.Length + b.Length) n <<= 1;
        var fa = new Complex[n];
        var fb = new Complex[n];
        for (int i = 0; i < a.Length; i++) fa[i] = a[i];
        for (int i = 0; i < b.Length; i++) fb[i] = b[i];
        Fft(fa, false);
        Fft(fb, false);
        for (int i = 0; i < n; i++) fa[i] = Complex.Conjugate(fa[i]) * fb[i];
        Fft(fa, true);
        var result = new double[maxLag + 1];
        for (int lag = 0; lag <= maxLag; lag++) result[lag] = fa[lag].Real / n;
        return result;
    }

    private static void Fft(Complex[] x, bool inverse)
    {
        int n = x.Length;
        for (int i = 1, j = 0; i < n; i++)
        {
            int bit = n >> 1;
            for (; (j & bit) != 0; bit >>= 1) j ^= bit;
            j ^= bit;
            if (i < j) (x[i], x[j]) = (x[j], x[i]);
        }
        for (int len = 2; len <= n; len <<= 1)
        {
            double ang = 2 * Math.PI / len * (inverse ? 1 : -1);
            var wl = new Complex(Math.Cos(ang), Math.Sin(ang));
            for (int i = 0; i < n; i += len)
            {
                var w = Complex.One;
                for (int k = 0; k < len / 2; k++)
                {
                    var u = x[i + k];
                    var v = x[i + k + len / 2] * w;
                    x[i + k] = u + v;
                    x[i + k + len / 2] = u - v;
                    w *= wl;
                }
            }
        }
    }

    private static string? Arg(string[] args, string name)
    {
        int i = Array.IndexOf(args, name);
        return i >= 0 && i + 1 < args.Length ? args[i + 1] : null;
    }
}
