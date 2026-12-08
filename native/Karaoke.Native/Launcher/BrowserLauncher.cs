using System.Diagnostics;
using Microsoft.Win32;

namespace Karaoke.Native.Launcher;

/// <summary>
/// Abertura do navegador (FASE_5 §6.2): Chrome → Edge → navegador padrão. Sem --user-data-dir:
/// o perfil normal mantém o login do YouTube e a permissão de microfone da origem.
/// </summary>
internal static class BrowserLauncher
{
    public static string Open(string url, bool appWindow)
    {
        foreach (string exe in new[] { "chrome.exe", "msedge.exe" })
        {
            string? path = Find(exe);
            if (path is null) continue;
            try
            {
                var psi = new ProcessStartInfo(path) { UseShellExecute = false };
                if (appWindow) psi.ArgumentList.Add($"--app={url}");
                else psi.ArgumentList.Add(url);
                Process.Start(psi)?.Dispose();
                LauncherLog.Write($"navegador: {path}{(appWindow ? " (--app)" : "")}");
                return path;
            }
            catch (Exception ex)
            {
                LauncherLog.Write($"falha ao abrir {path}: {ex.Message}");
            }
        }

        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })?.Dispose();
        LauncherLog.Write("navegador: padrão do sistema");
        return "padrão do sistema";
    }

    /// <summary>App Paths (HKCU, depois HKLM) e as pastas de instalação conhecidas.</summary>
    public static string? Find(string exe)
    {
        string subKey = $@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}";
        foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
        {
            try
            {
                using var key = hive.OpenSubKey(subKey);
                if (key?.GetValue(null) is string value)
                {
                    string path = value.Trim().Trim('"');
                    if (File.Exists(path)) return path;
                }
            }
            catch
            {
                /* sem acesso ao registro */
            }
        }

        string vendorDir = exe == "chrome.exe" ? @"Google\Chrome\Application" : @"Microsoft\Edge\Application";
        foreach (var folder in new[]
                 {
                     Environment.SpecialFolder.ProgramFiles,
                     Environment.SpecialFolder.ProgramFilesX86,
                     Environment.SpecialFolder.LocalApplicationData,
                 })
        {
            string baseDir = Environment.GetFolderPath(folder);
            if (string.IsNullOrEmpty(baseDir)) continue;
            string candidate = Path.Combine(baseDir, vendorDir, exe);
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }
}
