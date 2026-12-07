/**
 * Rota GET /api/health (CONTRACTS.md §2.1 e §5).
 * Executa `<worker> doctor` e reporta estado do servidor, acelerador, dependências e cache.
 */

import { execFile } from "node:child_process";
import { Router } from "express";
import { runtimePaths } from "../utils/runtimePaths.js";

function runWorkerDoctor({ command, baseArgs, cwd, timeoutMs = 15000 }) {
  return new Promise((resolve) => {
    execFile(
      command,
      [...baseArgs, "doctor"],
      { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !stdout) {
          resolve({
            ok: false,
            error: err.message,
            stderr: String(stderr || "").trim(),
          });
          return;
        }

        try {
          const parsed = JSON.parse(String(stdout || "").trim());
          resolve({ ok: true, report: parsed });
        } catch (parseErr) {
          resolve({
            ok: false,
            error: `Saída JSON inválida do doctor: ${parseErr.message}`,
            stderr: String(stderr || "").trim(),
          });
        }
      }
    );
  });
}

export function createHealthRouter({ cacheManager, micMonitorService = null, doctorOptions = {} }) {
  const command = doctorOptions.command ?? runtimePaths.worker.command;
  const baseArgs = doctorOptions.baseArgs ?? runtimePaths.worker.baseArgs;
  const cwd = doctorOptions.cwd ?? runtimePaths.worker.cwd;
  const cacheTtlMs = Number(doctorOptions.cacheTtlMs ?? 10000);

  let cachedDoctor = null;
  let cachedAt = 0;

  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const now = Date.now();
      const forceRefresh = req.query.refresh === "1";

      if (forceRefresh || !cachedDoctor || now - cachedAt > cacheTtlMs) {
        cachedDoctor = await runWorkerDoctor({ command, baseArgs, cwd });
        cachedAt = now;
      }

      const doctorOk =
        cachedDoctor.ok &&
        Boolean(cachedDoctor.report?.ffmpeg?.ok) &&
        Boolean(cachedDoctor.report?.yt_dlp?.ok);

      return res.json({
        status: doctorOk ? "ok" : "degraded",
        mode: runtimePaths.mode,
        uptime_seconds: Math.round(process.uptime()),
        cache: {
          root: cacheManager.cacheRoot,
          total_bytes: cacheManager.getTotalCacheBytes(),
          auto_cleanup: cacheManager.autoCleanup !== false,
          disk: typeof cacheManager.getDiskSpace === "function" ? cacheManager.getDiskSpace() : null,
        },
        worker: cachedDoctor.ok ? cachedDoctor.report : { error: cachedDoctor.error },
        // Retorno do microfone nativo (FASE_5 §6.3): false no Linux/WSL ou sem Karaoke.exe
        mic_monitor: Boolean(micMonitorService?.supported),
      });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}