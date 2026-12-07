/**
 * Retorno do microfone nativo (FASE_5 §6.3, CONTRACTS.md §13):
 * - GET   /api/monitor           → estado atual ({ supported, running, engine, latency_ms, ... })
 * - GET   /api/monitor/status    → estado + estatísticas ao vivo do processo nativo
 * - GET   /api/monitor/devices   → { inputs, outputs } (nomes como o Windows/Chrome mostram)
 * - POST  /api/monitor/start     → { input_label?, output_label?, gain?, engine? }
 * - PATCH /api/monitor           → { gain } (sem reiniciar o áudio)
 * - POST  /api/monitor/stop
 * Sem suporte (Linux/WSL ou sem Karaoke.exe): 501 MONITOR_UNSUPPORTED (exceto GET /api/monitor).
 */

import { Router } from "express";

export function createMonitorRouter({ micMonitorService }) {
  const router = Router();

  router.get("/", (_req, res) => res.json(micMonitorService.getState()));

  router.get("/status", async (_req, res, next) => {
    try {
      return res.json(await micMonitorService.status());
    } catch (err) {
      return next(err);
    }
  });

  router.get("/devices", async (_req, res, next) => {
    try {
      return res.json(await micMonitorService.listDevices());
    } catch (err) {
      return next(err);
    }
  });

  router.post("/start", async (req, res, next) => {
    try {
      return res.json(await micMonitorService.start(req.body ?? {}));
    } catch (err) {
      return next(err);
    }
  });

  router.patch("/", async (req, res, next) => {
    try {
      return res.json(await micMonitorService.setGain(req.body?.gain));
    } catch (err) {
      return next(err);
    }
  });

  router.post("/stop", async (_req, res, next) => {
    try {
      return res.json(await micMonitorService.stop());
    } catch (err) {
      return next(err);
    }
  });

  return router;
}
