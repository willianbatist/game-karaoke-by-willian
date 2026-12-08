using System.Diagnostics;
using System.Drawing;
using System.Windows.Forms;

namespace Karaoke.Native.Launcher;

/// <summary>
/// Modo padrão do Karaoke.exe (FASE_5 §6.1): instância única, checagens da pasta, backend no
/// Job Object, navegador e ícone na bandeja (Abrir · Pasta de dados · Ver log · Sair).
/// </summary>
internal static class LauncherApp
{
    private const string MutexName = @"Local\KaraokeByWillian";
    private const string Title = "Karaokê";

    public static int Run(string[] args)
    {
        var layout = PortableLayout.Detect();
        if (args.Contains("--selftest", StringComparer.OrdinalIgnoreCase))
        {
            return SelfTest.Run(layout);
        }

        // WinForms (bandeja, menus, diálogos) precisa de STA; o Main é MTA por causa do áudio.
        int exitCode = 0;
        var ui = new Thread(() => exitCode = RunInteractive(layout)) { Name = "launcher-ui" };
        ui.SetApartmentState(ApartmentState.STA);
        ui.Start();
        ui.Join();
        return exitCode;
    }

    private static int RunInteractive(PortableLayout layout)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.SetHighDpiMode(HighDpiMode.SystemAware);

        using var mutex = new Mutex(true, MutexName, out bool firstInstance);
        if (!firstInstance)
        {
            // Já está rodando: só abre o navegador de novo (2º duplo clique).
            var current = layout.ReadSettings();
            BrowserLauncher.Open($"http://127.0.0.1:{current.Port}/", current.AppWindow);
            return 0;
        }

        var missing = layout.MissingEssentials();
        if (missing.Count > 0)
        {
            Error($"A pasta do Karaokê está incompleta. Faltam:\n\n• {string.Join("\n• ", missing)}\n\n" +
                  "Copie a pasta inteira de novo (ou extraia o .zip completo).");
            return 2;
        }

        string? writeError = layout.EnsureWritableData();
        if (writeError is not null)
        {
            Error($"Não consigo gravar em:\n{layout.DataDir}\n\n{writeError}\n\n" +
                  "Se estiver num pendrive, confira se ele não está travado contra escrita e se tem espaço livre.");
            return 2;
        }

        LauncherLog.Open(layout.LogsDir);
        LauncherLog.Write($"Karaoke.exe iniciado em {layout.Root} (portátil: {layout.IsPortable}, dados: {layout.DataDir})");

        var settings = layout.ReadSettings();
        if (BackendProcess.IsPortInUse(settings.Port))
        {
            LauncherLog.Write($"porta {settings.Port} ocupada; saindo.");
            Error($"A porta {settings.Port} já está em uso por outro programa.\n\n" +
                  "Feche esse programa ou escolha outra porta em data\\config.override.json (\"server\": { \"port\": ... }).\n" +
                  "Atenção: trocar a porta faz o navegador pedir de novo a permissão do microfone.");
            return 3;
        }

        using var tray = new TrayContext(layout, settings);
        Application.Run(tray);
        LauncherLog.Write("Karaoke.exe encerrado.");
        return tray.ExitCode;
    }

    internal static void Error(string message) =>
        MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Error);

    private sealed class TrayContext : ApplicationContext
    {
        private readonly PortableLayout _layout;
        private readonly LauncherSettings _settings;
        private readonly BackendProcess _backend;
        private readonly NotifyIcon _icon;
        private readonly Control _ui = new();
        private bool _exiting;

        public int ExitCode { get; private set; }

        public TrayContext(PortableLayout layout, LauncherSettings settings)
        {
            _layout = layout;
            _settings = settings;
            _ui.CreateControl(); // marshaling de eventos do processo para a thread da UI

            var menu = new ContextMenuStrip();
            var open = menu.Items.Add("Abrir karaokê", null, (_, _) => OpenBrowser());
            open.Font = new Font(open.Font, FontStyle.Bold);
            menu.Items.Add("Abrir pasta de dados", null, (_, _) => Shell(_layout.DataDir));
            menu.Items.Add("Ver log", null, (_, _) => Shell(_backend!.LogPath));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Sair", null, (_, _) => Exit(0));

            _icon = new NotifyIcon
            {
                Icon = AppIcon.Small(),
                Text = "Karaokê — iniciando...",
                ContextMenuStrip = menu,
                Visible = true,
            };
            _icon.DoubleClick += (_, _) => OpenBrowser();

            _backend = new BackendProcess(layout, settings.Port);
            _backend.ExitedUnexpectedly += code => _ui.BeginInvoke(() => OnBackendDied(code));
            Application.ApplicationExit += (_, _) => StopBackend();

            try
            {
                _backend.Start();
            }
            catch (Exception ex)
            {
                LauncherLog.Write($"falha ao iniciar o backend: {ex}");
                _ui.BeginInvoke(() =>
                {
                    Error($"Não consegui iniciar o servidor do Karaokê:\n{ex.Message}");
                    Exit(4);
                });
                return;
            }
            _ = WaitAndOpenAsync();
        }

        private async Task WaitAndOpenAsync()
        {
            var sw = Stopwatch.StartNew();
            bool ready = await _backend.WaitReadyAsync(TimeSpan.FromSeconds(45));
            if (_exiting) return;
            if (!ready)
            {
                if (_backend.HasExited) return; // OnBackendDied já mostra o erro
                LauncherLog.Write("backend não respondeu em 45 s.");
                Error("O servidor do Karaokê não respondeu a tempo.\n\nÚltimas linhas do log:\n\n" + _backend.Tail());
                Exit(5);
                return;
            }

            LauncherLog.Write($"backend pronto em {sw.ElapsedMilliseconds} ms.");
            _icon.Text = $"Karaokê — 127.0.0.1:{_settings.Port}";
            OpenBrowser();
            _icon.ShowBalloonTip(4000, "Karaokê aberto",
                "O Karaokê continua rodando aqui na bandeja. Para fechar tudo, clique com o botão direito e escolha Sair.",
                ToolTipIcon.Info);
        }

        private void OpenBrowser()
        {
            try
            {
                BrowserLauncher.Open($"http://127.0.0.1:{_settings.Port}/", _settings.AppWindow);
            }
            catch (Exception ex)
            {
                LauncherLog.Write($"falha ao abrir o navegador: {ex.Message}");
                Error($"Não consegui abrir o navegador. Abra manualmente:\nhttp://127.0.0.1:{_settings.Port}/");
            }
        }

        private void OnBackendDied(int code)
        {
            if (_exiting) return;
            var answer = MessageBox.Show(
                $"O servidor do Karaokê parou inesperadamente (código {code}).\n\nÚltimas linhas do log:\n\n{_backend.Tail()}\n\nAbrir o log completo?",
                Title, MessageBoxButtons.YesNo, MessageBoxIcon.Error);
            if (answer == DialogResult.Yes) Shell(_backend.LogPath);
            Exit(6);
        }

        private static void Shell(string path)
        {
            try
            {
                Process.Start(new ProcessStartInfo(path) { UseShellExecute = true })?.Dispose();
            }
            catch (Exception ex)
            {
                LauncherLog.Write($"falha ao abrir {path}: {ex.Message}");
            }
        }

        private void StopBackend()
        {
            if (_exiting && _backend.HasExited) return;
            _exiting = true;
            _backend.Stop(TimeSpan.FromSeconds(3));
        }

        private void Exit(int code)
        {
            ExitCode = code;
            _icon.Visible = false;
            StopBackend();
            ExitThread();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _icon.Dispose();
                _backend.Dispose();
                _ui.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}

/// <summary>Ícone embutido (karaoke.ico) no tamanho da bandeja.</summary>
internal static class AppIcon
{
    public static Icon Small()
    {
        try
        {
            using var stream = typeof(AppIcon).Assembly.GetManifestResourceStream("Karaoke.Native.karaoke.ico");
            if (stream is not null) return new Icon(stream, SystemInformation.SmallIconSize);
        }
        catch
        {
            /* cai no ícone genérico */
        }
        return SystemIcons.Application;
    }
}
