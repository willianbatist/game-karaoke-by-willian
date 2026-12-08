using Karaoke.Native.Launcher;
using Karaoke.Native.MicMonitor;

namespace Karaoke.Native;

/// <summary>
/// Karaoke.exe — um executável, vários modos (FASE_5_BUILD_PORTATIL_WINDOWS.md §6):
///   Karaoke.exe                 → launcher: backend + navegador + ícone na bandeja (§6.1)
///   Karaoke.exe --selftest      → confere a pasta portátil e grava data\logs\selftest.json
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
            _ => LauncherApp.Run(args),
        };
    }
}
