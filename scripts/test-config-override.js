/**
 * Testes da T5.2 (FASE_5_BUILD_PORTATIL_WINDOWS.md §6.6):
 * - merge profundo de config/default.json com <dataDir>/config.override.json
 * - cache.auto_cleanup = false nunca remove músicas, mesmo acima do limite
 * - aviso de pouco espaço livre em /api/health
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApp } from "../backend/server.js";
import { createCacheManager } from "../backend/services/cacheManager.js";
import { createJobQueue } from "../backend/services/jobQueue.js";
import {
  CONFIG_DIR,
  deepMerge,
  loadDefaultConfig,
  OVERRIDE_FILE_NAME,
} from "../backend/utils/configLoader.js";

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const BASE_CONFIG = {
  server: { host: "127.0.0.1", port: 3000 },
  cache: { max_size_gb: 10, auto_cleanup: true, audio_format: "flac" },
  worker: { device: "auto", separation_model: "UVR_MDXNET_KARA_2.onnx" },
  tolerances: { easy: { full: 1.0, half: 2.0 } },
  list: [1, 2, 3],
};

function makeConfigDirs(t, overrideContent) {
  const root = makeTmpDir("karaoke-t52-cfg-");
  t.after(() => removeDir(root));
  const configDir = path.join(root, "config");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, "default.json"), JSON.stringify(BASE_CONFIG));
  if (overrideContent !== undefined) {
    fs.writeFileSync(path.join(dataDir, OVERRIDE_FILE_NAME), overrideContent);
  }
  return { configDir, dataDir };
}

/** Cria uma música "pronta" de mentira com um arquivo de tamanho conhecido. */
function writeFakeSong(cacheRoot, videoId, lastPlayed, sizeBytes = 1024) {
  const dir = path.join(cacheRoot, videoId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ schema_version: 1, video_id: videoId, status: "ready", user: { last_played: lastPlayed } })
  );
  fs.writeFileSync(path.join(dir, "instrumental.flac"), Buffer.alloc(sizeBytes));
}

test("deepMerge mescla objetos recursivamente e substitui escalares e arrays", () => {
  const merged = deepMerge(BASE_CONFIG, {
    server: { port: 37800 },
    cache: { auto_cleanup: false },
    list: [9],
    novo: { a: 1 },
  });
  assert.deepEqual(merged.server, { host: "127.0.0.1", port: 37800 });
  assert.deepEqual(merged.cache, { max_size_gb: 10, auto_cleanup: false, audio_format: "flac" });
  assert.deepEqual(merged.list, [9]);
  assert.deepEqual(merged.novo, { a: 1 });
  assert.deepEqual(merged.tolerances, BASE_CONFIG.tolerances);
  // Não altera o objeto de origem
  assert.equal(BASE_CONFIG.server.port, 3000);
  assert.equal(BASE_CONFIG.cache.auto_cleanup, true);
});

test("Sem config.override.json a configuração é exatamente o default.json", (t) => {
  const dirs = makeConfigDirs(t);
  assert.deepEqual(loadDefaultConfig(dirs), BASE_CONFIG);
});

test("config.override.json da pasta de dados é aplicado por cima do default.json", (t) => {
  const dirs = makeConfigDirs(
    t,
    JSON.stringify({
      server: { port: 37800 },
      cache: { auto_cleanup: false, max_size_gb: 50 },
      worker: { device: "cpu" },
      launcher: { app_window: true },
    })
  );
  const cfg = loadDefaultConfig(dirs);
  assert.equal(cfg.server.port, 37800);
  assert.equal(cfg.server.host, "127.0.0.1");
  assert.equal(cfg.cache.auto_cleanup, false);
  assert.equal(cfg.cache.max_size_gb, 50);
  assert.equal(cfg.cache.audio_format, "flac");
  assert.equal(cfg.worker.device, "cpu");
  assert.equal(cfg.worker.separation_model, "UVR_MDXNET_KARA_2.onnx");
  assert.deepEqual(cfg.launcher, { app_window: true });
});

test("Override com BOM (Bloco de Notas do Windows) é aceito", (t) => {
  const dirs = makeConfigDirs(t, "﻿" + JSON.stringify({ server: { port: 4000 } }));
  assert.equal(loadDefaultConfig(dirs).server.port, 4000);
});

test("Override inválido é ignorado com aviso, sem derrubar o app", (t) => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  t.after(() => {
    console.warn = originalWarn;
  });

  const broken = makeConfigDirs(t, "{ isto não é json");
  assert.deepEqual(loadDefaultConfig(broken), BASE_CONFIG);

  const notObject = makeConfigDirs(t, "[1, 2]");
  assert.deepEqual(loadDefaultConfig(notObject), BASE_CONFIG);

  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /JSON inválido/);
  assert.match(warnings[1], /objeto JSON/);
});

test("config/default.json real traz os novos padrões (auto_cleanup ligado, device auto)", () => {
  const raw = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, "default.json"), "utf-8"));
  assert.equal(raw.cache.auto_cleanup, true);
  assert.equal(raw.cache.min_free_mb, 500);
  assert.equal(raw.worker.device, "auto");
});

test("Com cache.auto_cleanup = false nenhuma música é removida acima do limite", (t) => {
  const cacheRoot = makeTmpDir("karaoke-t52-lru-off-");
  t.after(() => removeDir(cacheRoot));
  writeFakeSong(cacheRoot, "aaaaaaaaaaa", "2026-01-01T00:00:00.000Z");
  writeFakeSong(cacheRoot, "bbbbbbbbbbb", "2026-06-01T00:00:00.000Z");

  const cm = createCacheManager({ cacheRoot, autoCleanup: false });
  const result = cm.enforceLru({ maxBytes: 1 });
  assert.deepEqual(result.removed, []);
  assert.equal(result.skipped, true);
  assert.ok(fs.existsSync(path.join(cacheRoot, "aaaaaaaaaaa")));
  assert.ok(fs.existsSync(path.join(cacheRoot, "bbbbbbbbbbb")));
});

test("Com cache.auto_cleanup ligado o LRU continua removendo a mais antiga (comportamento de dev)", (t) => {
  const cacheRoot = makeTmpDir("karaoke-t52-lru-on-");
  t.after(() => removeDir(cacheRoot));
  writeFakeSong(cacheRoot, "aaaaaaaaaaa", "2026-01-01T00:00:00.000Z", 4096);
  writeFakeSong(cacheRoot, "bbbbbbbbbbb", "2026-06-01T00:00:00.000Z", 4096);

  const cm = createCacheManager({ cacheRoot });
  assert.equal(cm.autoCleanup, true);
  const total = cm.getTotalCacheBytes();
  const result = cm.enforceLru({ maxBytes: total - 1 });
  assert.deepEqual(result.removed, ["aaaaaaaaaaa"]);
  assert.ok(!fs.existsSync(path.join(cacheRoot, "aaaaaaaaaaa")));
  assert.ok(fs.existsSync(path.join(cacheRoot, "bbbbbbbbbbb")));
});

test("worker.device da configuração (ex.: override 'cpu') chega ao job.json do worker", async (t) => {
  const cacheRoot = makeTmpDir("karaoke-t52-device-");
  t.after(() => removeDir(cacheRoot));

  const captured = [];
  const fakeSupervisor = {
    runJob(jobPath) {
      captured.push(JSON.parse(fs.readFileSync(jobPath, "utf-8")));
      return {
        promise: Promise.resolve({
          exitCode: 30,
          timedOut: false,
          canceled: false,
          lastErrorEvent: { code: "TEST_STOP", message: "parado pelo teste", retryable: false },
        }),
        cancel() {},
      };
    },
  };

  const run = async (config, videoId) => {
    const queue = createJobQueue({
      cacheManager: createCacheManager({ cacheRoot }),
      supervisor: fakeSupervisor,
      config,
    });
    queue.enqueue(videoId);
    for (let i = 0; i < 100 && captured.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return captured.shift();
  };

  const withOverride = deepMerge(BASE_CONFIG, { worker: { device: "cpu" } });
  assert.equal((await run(withOverride, "ccccccccccc")).options.device, "cpu");

  const withoutDevice = { ...BASE_CONFIG, worker: { separation_model: "x.onnx" } };
  assert.equal((await run(withoutDevice, "ddddddddddd")).options.device, "auto");
});

test("getDiskSpace sinaliza pouco espaço livre conforme cache.min_free_mb", (t) => {
  const cacheRoot = makeTmpDir("karaoke-t52-disk-");
  t.after(() => removeDir(cacheRoot));

  const enough = createCacheManager({ cacheRoot, minFreeMb: 0 }).getDiskSpace();
  assert.ok(enough.free_bytes > 0);
  assert.equal(enough.low_space, false);

  const tooMuch = createCacheManager({ cacheRoot, minFreeMb: 1e12 }).getDiskSpace();
  assert.equal(tooMuch.low_space, true);
});

test("/api/health expõe auto_cleanup e o aviso de pouco espaço livre", async (t) => {
  const cacheRoot = makeTmpDir("karaoke-t52-health-");
  t.after(() => removeDir(cacheRoot));

  const app = createApp({
    config: BASE_CONFIG,
    cacheManager: createCacheManager({ cacheRoot, autoCleanup: false, minFreeMb: 1e12 }),
    dataDir: cacheRoot,
    // doctor falso: `node -e ... doctor` imprime um relatório mínimo
    doctorOptions: {
      command: process.execPath,
      baseArgs: ["-e", "console.log(JSON.stringify({ffmpeg:{ok:true},yt_dlp:{ok:true}}))"],
    },
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.cache.auto_cleanup, false);
  assert.equal(body.cache.disk.low_space, true);
  assert.ok(body.cache.disk.free_bytes > 0);
});
