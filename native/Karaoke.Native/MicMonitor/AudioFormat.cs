using System.Runtime.InteropServices;

namespace Karaoke.Native.MicMonitor;

internal enum SampleKind { Float32, Int16, Int24, Int32 }

/// <summary>
/// Formato de um fluxo WASAPI (lido do WAVEFORMATEX/EXTENSIBLE do mix format) e conversões
/// de/para float. O ponteiro nativo continua sendo dono do bloco (liberado em Dispose).
/// </summary>
internal sealed class AudioFormat : IDisposable
{
    private const ushort WaveFormatPcm = 1;
    private const ushort WaveFormatIeeeFloat = 3;
    private const ushort WaveFormatExtensible = 0xFFFE;
    private static readonly Guid SubtypePcm = new("00000001-0000-0010-8000-00aa00389b71");
    private static readonly Guid SubtypeFloat = new("00000003-0000-0010-8000-00aa00389b71");

    public IntPtr Pointer { get; private set; }
    public int Channels { get; }
    public int SampleRate { get; }
    public int BlockAlign { get; }
    public int BitsPerSample { get; }
    public SampleKind Kind { get; }

    public AudioFormat(IntPtr waveFormatEx)
    {
        Pointer = waveFormatEx;
        ushort tag = (ushort)Marshal.ReadInt16(waveFormatEx, 0);
        Channels = (ushort)Marshal.ReadInt16(waveFormatEx, 2);
        SampleRate = Marshal.ReadInt32(waveFormatEx, 4);
        BlockAlign = (ushort)Marshal.ReadInt16(waveFormatEx, 12);
        BitsPerSample = (ushort)Marshal.ReadInt16(waveFormatEx, 14);

        bool isFloat = tag == WaveFormatIeeeFloat;
        bool isPcm = tag == WaveFormatPcm;
        if (tag == WaveFormatExtensible)
        {
            var bytes = new byte[16];
            Marshal.Copy(waveFormatEx + 24, bytes, 0, 16);
            var sub = new Guid(bytes);
            isFloat = sub == SubtypeFloat;
            isPcm = sub == SubtypePcm;
        }

        int containerBits = Channels > 0 ? BlockAlign * 8 / Channels : 0;
        Kind = (isFloat, isPcm, containerBits) switch
        {
            (true, _, 32) => SampleKind.Float32,
            (_, true, 16) => SampleKind.Int16,
            (_, true, 24) => SampleKind.Int24,
            (_, true, 32) => SampleKind.Int32,
            _ => throw new AudioException("UNSUPPORTED_FORMAT",
                $"Formato de áudio não suportado (tag 0x{tag:X4}, {containerBits} bits)."),
        };
    }

    public string Describe() => $"{SampleRate} Hz, {Channels} canais, {Kind}";

    /// <summary>Lê <paramref name="frames"/> quadros intercalados e devolve float intercalado.</summary>
    public unsafe void ReadToFloat(IntPtr source, int frames, Span<float> destination)
    {
        int count = frames * Channels;
        switch (Kind)
        {
            case SampleKind.Float32:
                new ReadOnlySpan<float>((void*)source, count).CopyTo(destination);
                break;
            case SampleKind.Int16:
            {
                var s = new ReadOnlySpan<short>((void*)source, count);
                for (int i = 0; i < count; i++) destination[i] = s[i] * (1f / 32768f);
                break;
            }
            case SampleKind.Int24:
            {
                byte* p = (byte*)source;
                for (int i = 0; i < count; i++, p += 3)
                    destination[i] = ((p[0] << 8) | (p[1] << 16) | (p[2] << 24)) * (1f / 2147483648f);
                break;
            }
            case SampleKind.Int32:
            {
                var s = new ReadOnlySpan<int>((void*)source, count);
                for (int i = 0; i < count; i++) destination[i] = s[i] * (1f / 2147483648f);
                break;
            }
        }
    }

    /// <summary>Escreve float intercalado (já no número de canais deste formato) no buffer nativo.</summary>
    public unsafe void WriteFromFloat(ReadOnlySpan<float> source, int frames, IntPtr destination)
    {
        int count = frames * Channels;
        switch (Kind)
        {
            case SampleKind.Float32:
                source[..count].CopyTo(new Span<float>((void*)destination, count));
                break;
            case SampleKind.Int16:
            {
                var d = new Span<short>((void*)destination, count);
                for (int i = 0; i < count; i++) d[i] = (short)Math.Clamp(source[i] * 32767f, -32768f, 32767f);
                break;
            }
            case SampleKind.Int24:
            {
                byte* p = (byte*)destination;
                for (int i = 0; i < count; i++, p += 3)
                {
                    int v = (int)Math.Clamp(source[i] * 8388607f, -8388608f, 8388607f);
                    p[0] = (byte)v; p[1] = (byte)(v >> 8); p[2] = (byte)(v >> 16);
                }
                break;
            }
            case SampleKind.Int32:
            {
                var d = new Span<int>((void*)destination, count);
                for (int i = 0; i < count; i++) d[i] = (int)Math.Clamp(source[i] * 2147483647f, -2147483648f, 2147483647f);
                break;
            }
        }
    }

    public void Dispose()
    {
        if (Pointer != IntPtr.Zero)
        {
            NativeMethods.CoTaskMemFree(Pointer);
            Pointer = IntPtr.Zero;
        }
    }
}
