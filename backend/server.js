/**
 * Servidor HTTP orquestrador local (ARCHITECTURE.md §5.1 e §13.5).
 * Vinculado estritamente a 127.0.0.1 e servindo frontend/ + /api/* na mesma origem.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import configRouter from "./routes/config.js";
import { createHealthRouter } from "./routes/health.js";
import { createHistoryRouter } from "./routes/history.js";
import { createJobsRouter } from "./routes/jobs.js";
import { createMonitorRouter } from "./routes/monitor.js";
import { createPlayersRouter } from "./routes/players.js";
import { createPrepareRouter } from "./routes/prepare.js";
import { createSearchRouter } from "./routes/search.js";
import { createSongsRouter } from "./routes/songs.js";
import { createCacheManager } from "./services/cacheManager.js";
import { createCompatibilityService } from "./services/compatibilityService.js";
import { createHistoryService } from "./services/historyService.js";
import { createJobQueue } from "./services/jobQueue.js";
import { createLyricsService } from "./services/lyricsService.js";
import { createMicMonitorService } from "./services/micMonitorService.js";
import { createPlayerService } from "./services/playerService.js";
import { createProcessSupervisor } from "./services/processSupervisor.js";
import { createYoutubeSearchService } from "./services/youtubeSearchService.js";
import { CACHE_DIR, DATA_DIR, FRONTEND_DIR, loadDefaultConfig } from "./utils/configLoader.js";
import { errorHandler, sendError } from "./utils/errors.js";
import { runtimePaths } from "./utils/runtimePaths.js";

/**
 * Cria e configura a instância do Express (aceita injeção de dependências nos testes).
 */
export function createApp(overrides = {}) {
  const cfg = overrides.config ?? loadDefaultConfig();

  const cacheManager =
    overrides.cacheManager ??
    createCacheManager({
      cacheRoot: overrides.cacheRoot ?? CACHE_DIR,
      maxSizeGb: Number(cfg.cache?.max_size_gb ?? 10),
      autoCleanup: cfg.cache?.auto_cleanup !== false,
      minFreeMb: Number(cfg.cache?.min_free_mb ?? 500),
    });

  const supervisor = overrides.supervisor ?? createProcessSupervisor();

  const jobQueue =
    overrides.jobQueue ??
    createJobQueue({
      cacheManager,
      supervisor,
      config: cfg,
    });

  const lyricsService =
    overrides.lyricsService ??
    createLyricsService({
      cacheManager,
      config: cfg,
    });

  const compatibilityService =
    overrides.compatibilityService ??
    createCompatibilityService({
      cacheManager,
    });

  const youtubeSearchService =
    overrides.youtubeSearchService ??
    createYoutubeSearchService({
      cacheManager,
    });

  const micMonitorService = overrides.micMonitorService ?? createMicMonitorService();

  const historyService =
    overrides.historyService ??
    createHistoryService({
      dataDir: overrides.dataDir ?? DATA_DIR,
    });

  const playerService =
    overrides.playerService ??
    createPlayerService({
      dataDir: overrides.dataDir ?? DATA_DIR,
      historyService,
    });

  if (typeof playerService.setHistoryService === "function") {
    playerService.setHistoryService(historyService);
  }

  // Ao finalizar um job no Worker Python:
  // 1) Busca e salva a letra no LRCLIB
  // 2) Calcula e grava a compatibilidade definitiva (Fase 2) antes de fechar manifest.json como ready
  jobQueue.registerOnJobDone(async (videoId) => {
    const manifest = cacheManager.readManifest(videoId);
    if (!manifest) return;

    await lyricsService.fetchAndSaveLyrics(videoId, {
      title: manifest.source?.title ?? "",
      channel: manifest.source?.channel ?? "",
      duration: manifest.source?.duration ?? null,
    });

    compatibilityService.applyPostAnalysisToSong(videoId, { isJobActive: false });
  });

  const app = express();
  app.use(express.json());

  // Rotas da API (CONTRACTS.md §5 e Fase 4)
  app.use("/api/config", configRouter);
  app.use("/api/search", createSearchRouter({ youtubeSearchService }));
  app.use(
    "/api/prepare",
    createPrepareRouter({ jobQueue, lyricsService, compatibilityService })
  );
  app.use("/api/jobs", createJobsRouter({ jobQueue }));
  app.use(
    "/api/songs",
    createSongsRouter({ cacheManager, jobQueue, compatibilityService })
  );
  app.use("/api/players", createPlayersRouter({ playerService }));
  app.use("/api/history", createHistoryRouter({ historyService }));
  app.use("/api/monitor", createMonitorRouter({ micMonitorService }));
  app.use(
    "/api/health",
    createHealthRouter({
      cacheManager,
      micMonitorService,
      doctorOptions: overrides.doctorOptions,
    })
  );

  // Qualquer rota /api/* não mapeada devolve 404 padronizado em JSON
  app.use("/api", (_req, res) => {
    return sendError(res, 404, "NOT_FOUND", "Endpoint da API não encontrado.");
  });

  // Entrega os arquivos estáticos do frontend na mesma origem
  app.use(express.static(FRONTEND_DIR));

  // Tratamento global de erros
  app.use(errorHandler);

  // Expõe referências internas para reidratação na inicialização ou inspeção em testes
  app.locals.services = {
    cacheManager,
    supervisor,
    jobQueue,
    lyricsService,
    compatibilityService,
    youtubeSearchService,
    playerService,
    historyService,
    micMonitorService,
  };

  return app;
}

/**
 * Inicia o servidor escutando estritamente em 127.0.0.1 e reidrata músicas prontas do cache.
 */
export async function startServer() {
  const cfg = loadDefaultConfig();
  const host = "127.0.0.1"; // Segurança local: nunca expor em 0.0.0.0
  const port = Number(runtimePaths.port ?? cfg.server?.port ?? 3000);

  const app = createApp({ config: cfg });
  const { cacheManager, jobQueue } = app.locals.services;

  await cacheManager.rehydrate({
    hasActiveJob: jobQueue.hasActiveJob,
    onNeedsPostProcess: jobQueue.runPostProcess,
  });

  const server = app.listen(port, host, () => {
    console.log(`Servidor Karaokê Local ativo em http://${host}:${port}`);
  });

  if (runtimePaths.stdinLifeline) {
    watchStdinLifeline(server, app.locals.services);
  }

  return server;
}

/**
 * Iniciado pelo Karaoke.exe (FASE_5 §6.1): quando o launcher fecha o stdin (Sair na bandeja),
 * encerra o retorno do microfone, para de aceitar conexões e sai. Se demorar, o Job Object do
 * launcher encerra tudo de qualquer forma.
 */
export function watchStdinLifeline(server, services, { stdin = process.stdin, exit = (code) => process.exit(code) } = {}) {
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    console.log("Launcher encerrou: desligando o servidor.");
    try {
      services?.micMonitorService?.shutdown();
    } catch {
      /* segue encerrando */
    }
    server.close(() => exit(0));
    server.closeAllConnections?.(); // conexões keep-alive do navegador
    setTimeout(() => exit(0), 1500).unref?.();
  };
  stdin.on("end", shutdown);
  stdin.on("close", shutdown);
  stdin.on("error", shutdown);
  stdin.resume();
  return shutdown;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  startServer();
}