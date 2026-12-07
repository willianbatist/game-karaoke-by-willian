/**
 * Retorno do microfone nativo (FASE_5 §6.3, CONTRACTS.md §13).
 *
 * Controla um único processo `Karaoke.exe mic-monitor` por JSON Lines: comandos no stdin,
 * eventos no stdout (cada comando leva um "id", ecoado na resposta), logs livres no stderr.
 * - Iniciado sob demanda; encerrado ao parar o retorno (ou após ficar ocioso depois de listar
 *   dispositivos). Se o backend morrer, o stdin fecha e o processo nativo encerra sozinho.
 * - Eventos sem "id" são assíncronos (ex.: microfone desconectado): o estado vira parado e o
 *   erro fica em `lastError`.
 */

import { spawn } from "node:child_process";
import readline from "node:readline";
import { runtimePaths } from "../utils/runtimePaths.js";
import { AppError } from "../utils/errors.js";

const RESPONSE_TIMEOUT_MS = 15000;
const READY_TIMEOUT_MS = 10000;
const IDLE_SHUTDOWN_MS = 30000;
const ENGINES = new Set(["auto", "wasapi", "audiograph"]);

/** Códigos do processo nativo → status HTTP. */
const HTTP_STATUS_BY_CODE = {
  ACCESS_DENIED: 403,
  DEVICE_NOT_FOUND: 404,
  BAD_COMMAND: 400,
};

export function createMicMonitorService(options = {}) {
  const micMonitor = options.micMonitor !== undefined ? options.micMonitor : runtimePaths.micMonitor;
  const spawnFn = options.spawn ?? spawn;
  const responseTimeoutMs = Number(options.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS);
  const idleShutdownMs = Number(options.idleShutdownMs ?? IDLE_SHUTDOWN_MS);
  const supported = Boolean(micMonitor?.command);

  let child = null;
  let readyPromise = null;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject, timer, expect }
  let idleTimer = null;

  const state = {
    running: false,
    engine: null,
    mode: null,
    input: null,
    output: null,
    gain: null,
    latency_ms: null,
    period_ms: null,
    started_at: null,
    details: null,
    last_error: null,
  };

  function unsupportedError() {
    return new AppError(
      501,
      "MONITOR_UNSUPPORTED",
      "Retorno do microfone nativo indisponível neste sistema (só no Windows, com o Karaoke.exe)."
    );
  }

  function resetRunning() {
    state.running = false;
    state.engine = null;
    state.mode = null;
    state.input = null;
    state.output = null;
    state.latency_ms = null;
    state.period_ms = null;
    state.started_at = null;
    state.details = null;
  }

  function failAllPending(err) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  }

  function handleEvent(evt) {
    if (evt && evt.id !== undefined && pending.has(evt.id)) {
      const entry = pending.get(evt.id);
      pending.delete(evt.id);
      clearTimeout(entry.timer);
      if (evt.event === "error") {
        entry.reject(
          new AppError(HTTP_STATUS_BY_CODE[evt.code] ?? 500, evt.code || "MONITOR_ERROR", evt.message || "Erro no retorno do microfone.")
        );
      } else {
        entry.resolve(evt);
      }
      return;
    }

    // Eventos assíncronos (sem id)
    if (evt?.event === "error") {
      state.last_error = { code: evt.code, message: evt.message, at: new Date().toISOString() };
    } else if (evt?.event === "stopped") {
      resetRunning();
      scheduleIdleShutdown();
    }
  }

  function ensureProcess() {
    if (readyPromise) return readyPromise;

    readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const proc = spawnFn(micMonitor.command, micMonitor.args ?? ["mic-monitor"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child = proc;

      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new AppError(500, "MONITOR_START_TIMEOUT", "O processo do retorno do microfone não respondeu."));
        killProcess();
      }, READY_TIMEOUT_MS);

      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        let evt;
        try {
          evt = JSON.parse(line);
        } catch {
          return; // linha que não é JSON: ignora (stdout é só para eventos)
        }
        if (!settled && evt.event === "ready") {
          settled = true;
          clearTimeout(readyTimer);
          resolve(evt);
          return;
        }
        handleEvent(evt);
      });

      proc.stderr?.on("data", (chunk) => {
        const text = String(chunk).trim();
        if (text) console.error(`[mic-monitor] ${text}`);
      });

      proc.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new AppError(500, "MONITOR_SPAWN_FAILED", `Não foi possível iniciar o retorno do microfone: ${err.message}`));
        }
        onExit();
      });

      proc.on("exit", () => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new AppError(500, "MONITOR_EXITED", "O processo do retorno do microfone encerrou ao iniciar."));
        }
        onExit();
      });
    });

    return readyPromise;
  }

  function onExit() {
    child = null;
    readyPromise = null;
    clearTimeout(idleTimer);
    idleTimer = null;
    if (state.running) {
      state.last_error = {
        code: "MONITOR_EXITED",
        message: "O processo do retorno do microfone encerrou.",
        at: new Date().toISOString(),
      };
    }
    resetRunning();
    failAllPending(new AppError(500, "MONITOR_EXITED", "O processo do retorno do microfone encerrou."));
  }

  function killProcess() {
    const proc = child;
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch {
      /* já fechado */
    }
    setTimeout(() => {
      if (child === proc) proc.kill();
    }, 2000).unref?.();
  }

  function scheduleIdleShutdown() {
    clearTimeout(idleTimer);
    if (!child || state.running) return;
    idleTimer = setTimeout(() => {
      if (!state.running) killProcess();
    }, idleShutdownMs);
    idleTimer.unref?.();
  }

  async function send(cmd, payload = {}) {
    if (!supported) throw unsupportedError();
    await ensureProcess();
    clearTimeout(idleTimer);
    idleTimer = null;

    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new AppError(504, "MONITOR_TIMEOUT", `O retorno do microfone não respondeu a "${cmd}".`));
      }, responseTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ cmd, id, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new AppError(500, "MONITOR_EXITED", `Falha ao falar com o retorno do microfone: ${err.message}`));
      }
    });
  }

  function normalizeGain(value) {
    const gain = Number(value);
    if (value === undefined || value === null || value === "") return 1;
    if (!Number.isFinite(gain) || gain < 0 || gain > 4) {
      throw new AppError(400, "INVALID_GAIN", "gain deve ser um número entre 0 e 4.");
    }
    return gain;
  }

  function cleanLabel(value) {
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 300) : null;
  }

  async function listDevices() {
    const evt = await send("list_devices");
    if (!state.running) scheduleIdleShutdown();
    return { inputs: evt.inputs ?? [], outputs: evt.outputs ?? [] };
  }

  async function start(body = {}) {
    const engine = body.engine ?? "auto";
    if (!ENGINES.has(engine)) {
      throw new AppError(400, "INVALID_ENGINE", 'engine deve ser "auto", "wasapi" ou "audiograph".');
    }
    const payload = {
      input_label: cleanLabel(body.input_label),
      output_label: cleanLabel(body.output_label),
      gain: normalizeGain(body.gain),
      engine,
    };

    try {
      const evt = await send("start", payload);
      Object.assign(state, {
        running: true,
        engine: evt.engine ?? null,
        mode: evt.mode ?? null,
        input: evt.input ?? null,
        output: evt.output ?? null,
        gain: evt.gain ?? payload.gain,
        latency_ms: evt.latency_ms ?? null,
        period_ms: evt.period_ms ?? null,
        started_at: new Date().toISOString(),
        details: evt.details ?? null,
        last_error: null,
      });
      if (evt.fallback_reason) state.details = { ...(state.details ?? {}), fallback_reason: evt.fallback_reason };
      return getState();
    } catch (err) {
      if (err instanceof AppError) {
        state.last_error = { code: err.code, message: err.message, at: new Date().toISOString() };
      }
      resetRunning();
      scheduleIdleShutdown();
      throw err;
    }
  }

  async function setGain(value) {
    const gain = normalizeGain(value);
    if (!state.running) {
      throw new AppError(409, "MONITOR_NOT_RUNNING", "O retorno do microfone não está ligado.");
    }
    const evt = await send("set_gain", { gain });
    state.gain = evt.gain ?? gain;
    return getState();
  }

  async function stop() {
    if (!supported) throw unsupportedError();
    if (child) {
      try {
        await send("stop");
      } catch {
        /* processo já pode ter saído: o estado é resetado abaixo */
      }
      killProcess();
    }
    resetRunning();
    return getState();
  }

  async function status() {
    if (!supported) throw unsupportedError();
    if (!state.running || !child) return getState();
    const evt = await send("status");
    const live = { ...evt };
    delete live.event;
    delete live.id;
    if (typeof live.latency_ms === "number") state.latency_ms = live.latency_ms;
    return { ...getState(), live };
  }

  function getState() {
    return { supported, ...state };
  }

  function shutdown() {
    clearTimeout(idleTimer);
    killProcess();
  }

  return { supported, listDevices, start, setGain, stop, status, getState, shutdown };
}
