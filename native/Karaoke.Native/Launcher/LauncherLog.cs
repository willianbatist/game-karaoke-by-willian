using System.Text;

namespace Karaoke.Native.Launcher;

/// <summary>data\logs\launcher.log (os 3 últimos arquivos são mantidos).</summary>
internal static class LauncherLog
{
    private static readonly object Gate = new();
    private static StreamWriter? _writer;

    public static void Open(string logsDir)
    {
        lock (Gate)
        {
            try
            {
                string path = Path.Combine(logsDir, "launcher.log");
                Rotate(path);
                _writer = new StreamWriter(new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false))
                {
                    AutoFlush = true,
                };
            }
            catch
            {
                _writer = null; // sem log não impede o jogo de abrir
            }
        }
    }

    public static void Write(string message)
    {
        lock (Gate)
        {
            try
            {
                _writer?.WriteLine($"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {message}");
            }
            catch
            {
                /* disco cheio / pendrive removido */
            }
        }
    }

    /// <summary>name.log → name.1.log → name.2.log (o mais antigo é descartado).</summary>
    public static void Rotate(string path, int keep = 3)
    {
        try
        {
            string dir = Path.GetDirectoryName(path)!;
            string stem = Path.GetFileNameWithoutExtension(path);
            string ext = Path.GetExtension(path);
            string Numbered(int i) => Path.Combine(dir, $"{stem}.{i}{ext}");

            string oldest = Numbered(keep - 1);
            if (File.Exists(oldest)) File.Delete(oldest);
            for (int i = keep - 2; i >= 1; i--)
            {
                if (File.Exists(Numbered(i))) File.Move(Numbered(i), Numbered(i + 1));
            }
            if (File.Exists(path)) File.Move(path, Numbered(1));
        }
        catch
        {
            /* arquivo aberto por outro programa: sobrescreve */
        }
    }
}
