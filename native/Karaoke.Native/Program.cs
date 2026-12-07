using Karaoke.Native.MicMonitor;

namespace Karaoke.Native;

/// <summary>
/// Karaoke.exe — um executável, vários modos (FASE_5_BUILD_PORTATIL_WINDOWS.md §6):
///   Karaoke.exe                 → launcher (T5.6)
///   Karaoke.exe mic-monitor     → retorno do microfone controlado por JSON Lines (§6.3)
///   Karaoke.exe mic-latency     → mede o atraso real do retorno de cada motor (diagnóstico)
/// </summary>
internal static class Program
{
    [MTAThread]
    private static int Main(string[] args)
    {
        string mode = args.Length > 0 ? args[0] : "";
        return mode switch
        {
            "mic-monitor" => MicMonitorHost.Run(),
            "mic-latency" => LatencyProbe.Run(args[1..]),
            _ => Launcher(),
        };
    }

    private static int Launcher()
    {
        // Implementado na T5.6 (bandeja, Job Object, abertura do navegador, --selftest).
        Console.Error.WriteLine("Karaoke.exe: o launcher ainda não foi implementado (FASE_5 T5.6).");
        return 2;
    }
}
