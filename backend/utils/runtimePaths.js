/**
 * Contrato de ambiente do backend (FASE_5_BUILD_PORTATIL_WINDOWS.md §5).
 *
 * Único lugar do backend que lê variáveis `KARAOKE_*`. Precedência:
 *   variável `KARAOKE_*` definida (não vazia) → layout de desenvolvimento (repo, worker/.venv, PATH).
 * Sem nenhuma variável definida, o comportamento de desenvolvimento não muda.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getVenvPaths, ROOT_DIR } from "../../scripts/lib/venvPaths.js";

function readEnv(env, name) {
  const value = env[name];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function readEnvPath(env, name) {
  const value = readEnv(env, name);
  return value ? path.resolve(value) : null;
}

function parsePort(value) {
  if (value === null) return null;
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/**
 * Resolve todos os caminhos de runtime a partir de um ambiente (injetável nos testes).
 */
export function resolveRuntimePaths(env = process.env, options = {}) {
  const exists = options.exists ?? fs.existsSync;
  const venv = options.venvPaths ?? getVenvPaths();
  const devRoot = options.devRoot ?? ROOT_DIR;

  const mode = readEnv(env, "KARAOKE_MODE") === "portable" ? "portable" : "dev";
  const appDir = readEnvPath(env, "KARAOKE_APP_DIR") ?? devRoot;
  const explicitDataDir = readEnvPath(env, "KARAOKE_DATA_DIR");

  // Dev: dados em backend/data e cache em backend/cache. Portátil: tudo sob KARAOKE_DATA_DIR.
  const dataDir = explicitDataDir ?? path.join(appDir, "backend", "data");
  const cacheDir =
    readEnvPath(env, "KARAOKE_CACHE_DIR") ??
    (explicitDataDir ? path.join(explicitDataDir, "cache") : path.join(appDir, "backend", "cache"));

  const workerCmd = readEnvPath(env, "KARAOKE_WORKER_CMD");
  const worker = workerCmd
    ? { command: workerCmd, baseArgs: [], cwd: appDir }
    : { command: venv.pythonBin, baseArgs: ["-m", "karaoke_worker"], cwd: appDir };

  const nodeBin = readEnvPath(env, "KARAOKE_NODE") ?? process.execPath;

  // O yt-dlp só ativa o deno por padrão; o YouTube exige um runtime JS. Usa o Node que já
  // roda o backend (no portátil, runtime\node.exe) — FASE_5 §6.4.
  const ytdlp = {
    ...resolveYtDlp(env, venv, exists),
    jsRuntimeArgs: ["--js-runtimes", `node:${nodeBin}`],
  };

  const micMonitorCmd = readEnvPath(env, "KARAOKE_MIC_MONITOR_CMD") ?? findDevMicMonitor(devRoot, exists, options.platform);

  return {
    mode,
    appDir,
    configDir: path.join(appDir, "config"),
    frontendDir: path.join(appDir, "frontend"),
    dataDir,
    cacheDir,
    tempDir: readEnvPath(env, "KARAOKE_TEMP_DIR") ?? os.tmpdir(),
    worker,
    ytdlp,
    nodeBin,
    micMonitor: micMonitorCmd ? { command: micMonitorCmd, args: ["mic-monitor"] } : null,
    port: parsePort(readEnv(env, "KARAOKE_PORT")),
    // Launcher (FASE_5 §6.1): stdin fechado = pedido de saída limpa do backend.
    stdinLifeline: readEnv(env, "KARAOKE_STDIN_LIFELINE") === "1",
  };
}

/**
 * Dev no Windows: usa o Karaoke.exe compilado localmente (`dotnet build` em native/Karaoke.Native),
 * se existir. Fora do Windows (Linux/WSL) o retorno nativo não existe → null.
 */
function findDevMicMonitor(devRoot, exists, platform = process.platform) {
  if (platform !== "win32") return null;
  const binDir = path.join(devRoot, "native", "Karaoke.Native", "bin");
  for (const config of ["Release", "Debug"]) {
    const candidate = path.join(binDir, config, "net10.0-windows10.0.19041.0", "Karaoke.exe");
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * yt-dlp: KARAOKE_YTDLP → YTDLP_BIN (legado) → venv/yt-dlp → venv/python -m yt_dlp → PATH.
 */
function resolveYtDlp(env, venv, exists) {
  const explicit = readEnvPath(env, "KARAOKE_YTDLP");
  if (explicit) return { bin: explicit, prefixArgs: [] };

  const legacy = readEnvPath(env, "YTDLP_BIN");
  if (legacy && exists(legacy)) return { bin: legacy, prefixArgs: [] };

  if (venv.hasVenvYtdlp) return { bin: venv.ytdlpBin, prefixArgs: [] };
  if (venv.hasVenv) return { bin: venv.pythonBin, prefixArgs: ["-m", "yt_dlp"] };
  return { bin: "yt-dlp", prefixArgs: [] };
}

/** Caminhos do processo atual, resolvidos uma única vez na carga do módulo. */
export const runtimePaths = resolveRuntimePaths();
