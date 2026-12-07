/**
 * Testes da T5.5 — micMonitorService + rotas /api/monitor (CONTRACTS.md §13), com um processo
 * falso (scripts/fake-mic-monitor.js) no lugar do `Karaoke.exe mic-monitor`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";

import { createMicMonitorService } from "../backend/services/micMonitorService.js";
import { createMonitorRouter } from "../backend/routes/monitor.js";
import { AppError, errorHandler } from "../backend/utils/errors.js";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-mic-monitor.js");

function trackingSpawn() {
  const children = [];
  const spawnFn = (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    children.push(child);
    return child;
  };
  return { spawnFn, children };
}

function fakeService(extra = {}) {
  const { spawnFn, children } = trackingSpawn();
  const service = createMicMonitorService({
    micMonitor: { command: process.execPath, args: [FAKE] },
    spawn: spawnFn,
    idleShutdownMs: 200,
    ...extra,
  });
  return { service, children };
}

function waitExit(child, ms = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function withServer(service, fn) {
  const app = express();
  app.use(express.json());
  app.use("/api/monitor", createMonitorRouter({ micMonitorService: service }));
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/monitor`;
  try {
    await fn(base);
  } finally {
    service.shutdown();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("Sem Karaoke.exe (Linux/WSL): supported=false e rotas respondem 501 MONITOR_UNSUPPORTED", async () => {
  const service = createMicMonitorService({ micMonitor: null });
  assert.equal(service.supported, false);
  await withServer(service, async (base) => {
    const state = await (await fetch(base)).json();
    assert.equal(state.supported, false);
    assert.equal(state.running, false);

    for (const [method, url] of [
      ["GET", `${base}/devices`],
      ["POST", `${base}/start`],
      ["POST", `${base}/stop`],
      ["GET", `${base}/status`],
    ]) {
      const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      assert.equal(res.status, 501, `${method} ${url}`);
      assert.equal((await res.json()).error.code, "MONITOR_UNSUPPORTED");
    }
  });
});

test("Fluxo completo: dispositivos, ligar, ganho sem reiniciar, status ao vivo e desligar (processo encerra)", async () => {
  const { service, children } = fakeService();
  await withServer(service, async (base) => {
    const devices = await (await fetch(`${base}/devices`)).json();
    assert.equal(devices.inputs[0].label, "Microfone (Fake USB)");
    assert.equal(devices.outputs[0].default, true);

    const startRes = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input_label: "Microfone (Fake USB)", output_label: "Alto-falantes (Fake)", gain: 0.8 }),
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json();
    assert.equal(started.running, true);
    assert.equal(started.engine, "wasapi");
    assert.equal(started.latency_ms, 12.5);
    assert.equal(started.gain, 0.8);

    const gainRes = await fetch(base, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ gain: 1.5 }),
    });
    const afterGain = await gainRes.json();
    assert.equal(afterGain.gain, 1.5);
    assert.equal(afterGain.running, true);
    assert.equal(children.length, 1, "ganho não pode reiniciar o processo");

    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.live.underruns, 0);
    assert.equal(status.live.latency_ms, 13.1);

    const stopped = await (await fetch(`${base}/stop`, { method: "POST" })).json();
    assert.equal(stopped.running, false);
    assert.ok(await waitExit(children[0]), "processo nativo deve encerrar ao desligar o retorno");
  });
});

test("ACCESS_DENIED vira 403 com o código; DEVICE_NOT_FOUND vira 404; estado guarda o último erro", async () => {
  const { service } = fakeService();
  await withServer(service, async (base) => {
    const denied = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input_label: "negado" }),
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, "ACCESS_DENIED");
    const state = await (await fetch(base)).json();
    assert.equal(state.running, false);
    assert.equal(state.last_error.code, "ACCESS_DENIED");

    const missing = await fetch(`${base}/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input_label: "sumiu" }),
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "DEVICE_NOT_FOUND");
  });
});

test("Erro assíncrono (microfone desconectado) desliga o estado e registra DEVICE_LOST", async () => {
  const { service } = fakeService();
  try {
    const started = await service.start({ input_label: "cai" });
    assert.equal(started.running, true);
    await new Promise((r) => setTimeout(r, 300));
    const state = service.getState();
    assert.equal(state.running, false);
    assert.equal(state.last_error.code, "DEVICE_LOST");
  } finally {
    service.shutdown();
  }
});

test("Validação: ganho fora de 0..4 e engine inválido → 400; ganho sem retorno ligado → 409", async () => {
  const { service } = fakeService();
  try {
    await assert.rejects(service.start({ gain: 9 }), (err) => err instanceof AppError && err.statusCode === 400 && err.code === "INVALID_GAIN");
    await assert.rejects(service.start({ engine: "exclusivo" }), (err) => err.code === "INVALID_ENGINE");
    await assert.rejects(service.setGain(1), (err) => err.statusCode === 409 && err.code === "MONITOR_NOT_RUNNING");
  } finally {
    service.shutdown();
  }
});

test("Listar dispositivos sem ligar o retorno encerra o processo ocioso; processo que morre é recriado", async () => {
  const { service, children } = fakeService();
  try {
    await service.listDevices();
    assert.ok(await waitExit(children[0], 3000), "processo ocioso deve encerrar após idleShutdownMs");

    const again = await service.listDevices();
    assert.equal(again.inputs.length, 1);
    assert.equal(children.length, 2, "novo processo criado sob demanda");
  } finally {
    service.shutdown();
  }
});

test("Processo encerrado no meio do retorno: estado volta a parado com MONITOR_EXITED", async () => {
  const { service, children } = fakeService();
  try {
    await service.start({});
    children[0].kill();
    await waitExit(children[0]);
    await new Promise((r) => setTimeout(r, 50));
    const state = service.getState();
    assert.equal(state.running, false);
    assert.equal(state.last_error.code, "MONITOR_EXITED");
  } finally {
    service.shutdown();
  }
});
