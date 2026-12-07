/**
 * Testes da T5.1 — contrato de ambiente KARAOKE_* (FASE_5_BUILD_PORTATIL_WINDOWS.md §5).
 * - resolveRuntimePaths(): sem variáveis = layout de dev; com variáveis = só os caminhos informados
 * - processo Node real: configLoader e runtimePaths respeitam o ambiente herdado
 * - worker Python (util/paths.py): mesmo contrato do lado do worker (pulado se não houver venv)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveRuntimePaths } from "../backend/utils/runtimePaths.js";
import { getVenvPaths, ROOT_DIR } from "./lib/venvPaths.js";

const FAKE_VENV = {
  pythonBin: "/fake/venv/python",
  ytdlpBin: "/fake/venv/yt-dlp",
  hasVenv: true,
  hasVenvYtdlp: true,
};

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** Ambiente sem nenhuma variável KARAOKE_* (nem YTDLP_BIN) herdada do processo de teste. */
function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("KARAOKE_") && key !== "YTDLP_BIN") env[key] = value;
  }
  return { ...env, ...extra };
}

/** Só o comando do yt-dlp (bin + prefixo), sem os argumentos de runtime JS. */
function ytdlpCommand(rp) {
  return { bin: rp.ytdlp.bin, prefixArgs: rp.ytdlp.prefixArgs };
}

test("Sem variáveis KARAOKE_* o layout de desenvolvimento é mantido", () => {
  const rp = resolveRuntimePaths({}, { venvPaths: FAKE_VENV, devRoot: "/repo" });
  assert.equal(rp.mode, "dev");
  assert.equal(rp.appDir, "/repo");
  assert.equal(rp.configDir, path.join("/repo", "config"));
  assert.equal(rp.frontendDir, path.join("/repo", "frontend"));
  assert.equal(rp.cacheDir, path.join("/repo", "backend", "cache"));
  assert.equal(rp.dataDir, path.join("/repo", "backend", "data"));
  assert.deepEqual(rp.worker, {
    command: "/fake/venv/python",
    baseArgs: ["-m", "karaoke_worker"],
    cwd: "/repo",
  });
  assert.deepEqual(ytdlpCommand(rp), { bin: "/fake/venv/yt-dlp", prefixArgs: [] });
  assert.equal(rp.tempDir, os.tmpdir());
  assert.equal(rp.port, null);
  assert.equal(rp.micMonitor, null);
});

test("Com variáveis KARAOKE_* backend usa exclusivamente os caminhos informados", () => {
  const root = path.resolve("/pendrive/Karaoke");
  const env = {
    KARAOKE_MODE: "portable",
    KARAOKE_APP_DIR: path.join(root, "app"),
    KARAOKE_DATA_DIR: path.join(root, "data"),
    KARAOKE_WORKER_CMD: path.join(root, "worker", "karaoke-worker.exe"),
    KARAOKE_YTDLP: path.join(root, "bin", "yt-dlp.exe"),
    KARAOKE_TEMP_DIR: path.join(root, "tmp"),
    KARAOKE_NODE: path.join(root, "runtime", "node.exe"),
    KARAOKE_MIC_MONITOR_CMD: path.join(root, "Karaoke.exe"),
    KARAOKE_PORT: "37800",
  };
  const rp = resolveRuntimePaths(env, { venvPaths: FAKE_VENV, devRoot: "/repo" });

  assert.equal(rp.mode, "portable");
  assert.equal(rp.appDir, path.join(root, "app"));
  assert.equal(rp.configDir, path.join(root, "app", "config"));
  assert.equal(rp.frontendDir, path.join(root, "app", "frontend"));
  assert.equal(rp.dataDir, path.join(root, "data"));
  assert.equal(rp.cacheDir, path.join(root, "data", "cache"));
  assert.deepEqual(rp.worker, {
    command: path.join(root, "worker", "karaoke-worker.exe"),
    baseArgs: [],
    cwd: path.join(root, "app"),
  });
  assert.deepEqual(ytdlpCommand(rp), { bin: path.join(root, "bin", "yt-dlp.exe"), prefixArgs: [] });
  assert.equal(rp.tempDir, path.join(root, "tmp"));
  assert.equal(rp.nodeBin, path.join(root, "runtime", "node.exe"));
  assert.deepEqual(rp.micMonitor, {
    command: path.join(root, "Karaoke.exe"),
    args: ["mic-monitor"],
  });
  assert.equal(rp.port, 37800);

  // Nenhum caminho resolvido pode apontar para o repositório de dev
  const serialized = JSON.stringify(rp);
  assert.ok(!serialized.includes("/repo"), "vazou caminho do layout de dev");
  assert.ok(!serialized.includes("/fake/venv"), "vazou caminho do venv de dev");
});

test("Valores vazios são ignorados, porta inválida vira null e KARAOKE_CACHE_DIR tem prioridade", () => {
  const rp = resolveRuntimePaths(
    {
      KARAOKE_APP_DIR: "   ",
      KARAOKE_DATA_DIR: "/dados",
      KARAOKE_CACHE_DIR: "/outro-cache",
      KARAOKE_PORT: "99999",
      KARAOKE_MODE: "qualquer",
    },
    { venvPaths: FAKE_VENV, devRoot: "/repo" }
  );
  assert.equal(rp.appDir, "/repo");
  assert.equal(rp.mode, "dev");
  assert.equal(rp.dataDir, path.resolve("/dados"));
  assert.equal(rp.cacheDir, path.resolve("/outro-cache"));
  assert.equal(rp.port, null);
});

test("Ordem de resolução do yt-dlp: KARAOKE_YTDLP > YTDLP_BIN existente > venv > python -m > PATH", () => {
  const noVenv = { pythonBin: "/py", ytdlpBin: "yt-dlp", hasVenv: false, hasVenvYtdlp: false };
  const onlyPython = { ...noVenv, hasVenv: true };
  const exists = (p) => p === path.resolve("/legado/yt-dlp");

  const yt = (env, venvPaths) => ytdlpCommand(resolveRuntimePaths(env, { venvPaths, exists }));

  assert.deepEqual(yt({ KARAOKE_YTDLP: "/novo/yt-dlp", YTDLP_BIN: "/legado/yt-dlp" }, FAKE_VENV), {
    bin: path.resolve("/novo/yt-dlp"),
    prefixArgs: [],
  });
  assert.deepEqual(yt({ YTDLP_BIN: "/legado/yt-dlp" }, FAKE_VENV), {
    bin: path.resolve("/legado/yt-dlp"),
    prefixArgs: [],
  });
  assert.deepEqual(yt({ YTDLP_BIN: "/nao-existe" }, FAKE_VENV), { bin: "/fake/venv/yt-dlp", prefixArgs: [] });
  assert.deepEqual(yt({}, onlyPython), { bin: "/py", prefixArgs: ["-m", "yt_dlp"] });
  assert.deepEqual(yt({}, noVenv), { bin: "yt-dlp", prefixArgs: [] });
});

test("yt-dlp recebe o Node como runtime JS: KARAOKE_NODE ou o Node que roda o backend", () => {
  const portable = resolveRuntimePaths(
    { KARAOKE_NODE: "/pendrive/runtime/node.exe" },
    { venvPaths: FAKE_VENV, devRoot: "/repo" }
  );
  assert.deepEqual(portable.ytdlp.jsRuntimeArgs, [
    "--js-runtimes",
    `node:${path.resolve("/pendrive/runtime/node.exe")}`,
  ]);

  const dev = resolveRuntimePaths({}, { venvPaths: FAKE_VENV, devRoot: "/repo" });
  assert.equal(dev.nodeBin, process.execPath);
  assert.deepEqual(dev.ytdlp.jsRuntimeArgs, ["--js-runtimes", `node:${process.execPath}`]);
});

test("Processo Node real: configLoader e runtimePaths seguem o ambiente herdado", (t) => {
  const tmp = makeTmpDir("karaoke-t51-node-");
  t.after(() => removeDir(tmp));

  const script =
    "const rp = await import('./backend/utils/runtimePaths.js');" +
    "const cfg = await import('./backend/utils/configLoader.js');" +
    "console.log(JSON.stringify({ rp: rp.runtimePaths, cache: cfg.CACHE_DIR, data: cfg.DATA_DIR, frontend: cfg.FRONTEND_DIR }));";
  const run = (env) =>
    JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: ROOT_DIR,
        env,
        encoding: "utf8",
      })
    );

  const dev = run(cleanEnv());
  assert.equal(dev.cache, path.join(ROOT_DIR, "backend", "cache"));
  assert.equal(dev.data, path.join(ROOT_DIR, "backend", "data"));
  assert.equal(dev.frontend, path.join(ROOT_DIR, "frontend"));
  assert.equal(dev.rp.mode, "dev");

  const portable = run(
    cleanEnv({
      KARAOKE_MODE: "portable",
      KARAOKE_DATA_DIR: path.join(tmp, "data"),
      KARAOKE_WORKER_CMD: path.join(tmp, "worker", "karaoke-worker.exe"),
      KARAOKE_PORT: "37800",
    })
  );
  assert.equal(portable.cache, path.join(tmp, "data", "cache"));
  assert.equal(portable.data, path.join(tmp, "data"));
  assert.equal(portable.rp.mode, "portable");
  assert.equal(portable.rp.port, 37800);
  assert.deepEqual(portable.rp.worker.baseArgs, []);
  assert.equal(portable.rp.worker.command, path.join(tmp, "worker", "karaoke-worker.exe"));
});

test("Worker Python (util/paths.py) segue o mesmo contrato", (t) => {
  const venv = getVenvPaths();
  if (!venv.hasVenv) {
    t.skip("worker/.venv não encontrado");
    return;
  }

  const tmp = makeTmpDir("karaoke-t51-py-");
  t.after(() => removeDir(tmp));

  const fakeFfmpeg = path.join(tmp, "bin", "ffmpeg.exe");
  const fakeYtdlp = path.join(tmp, "bin", "yt-dlp.exe");
  fs.mkdirSync(path.dirname(fakeFfmpeg), { recursive: true });
  fs.writeFileSync(fakeFfmpeg, "");
  fs.writeFileSync(fakeYtdlp, "");

  const code =
    "import json; from karaoke_worker.util import paths as p;" +
    "print(json.dumps({'mode': p.mode(), 'frozen': p.is_frozen(), 'config': str(p.config_file())," +
    " 'profile': str(p.profile_file()), **p.describe()}))";
  const run = (env) =>
    JSON.parse(
      execFileSync(venv.pythonBin, ["-c", code], {
        cwd: ROOT_DIR,
        env: { ...env, PYTHONPATH: path.join(ROOT_DIR, "worker") },
        encoding: "utf8",
      })
    );

  const dev = run(cleanEnv());
  assert.equal(dev.mode, "dev");
  assert.equal(dev.frozen, false);
  assert.equal(path.resolve(dev.worker_dir), path.join(ROOT_DIR, "worker"));
  assert.equal(path.resolve(dev.models_dir), path.join(ROOT_DIR, "worker", "models"));
  assert.equal(path.resolve(dev.config), path.join(ROOT_DIR, "config", "default.json"));

  const portable = run(
    cleanEnv({
      KARAOKE_MODE: "portable",
      KARAOKE_APP_DIR: path.join(tmp, "app"),
      KARAOKE_WORKER_DIR: path.join(tmp, "worker"),
      KARAOKE_MODELS_DIR: path.join(tmp, "worker", "models"),
      KARAOKE_DATA_DIR: path.join(tmp, "data"),
      KARAOKE_TEMP_DIR: path.join(tmp, "tmp"),
      KARAOKE_FFMPEG: fakeFfmpeg,
      KARAOKE_YTDLP: fakeYtdlp,
      KARAOKE_FFPROBE: path.join(tmp, "bin", "nao-existe.exe"),
    })
  );
  assert.equal(portable.mode, "portable");
  assert.equal(portable.app_dir, path.join(tmp, "app"));
  assert.equal(portable.config, path.join(tmp, "app", "config", "default.json"));
  assert.equal(portable.worker_dir, path.join(tmp, "worker"));
  assert.equal(portable.profile, path.join(tmp, "worker", "accelerator_profile.json"));
  assert.equal(portable.models_dir, path.join(tmp, "worker", "models"));
  assert.equal(portable.data_dir, path.join(tmp, "data"));
  assert.equal(portable.temp_dir, path.join(tmp, "tmp"));
  assert.equal(portable.ffmpeg, fakeFfmpeg);
  assert.equal(portable.yt_dlp, fakeYtdlp);
  // Variável apontando para arquivo inexistente não cai no PATH: o doctor deve reportar ausência
  assert.equal(portable.ffprobe, null);
});
