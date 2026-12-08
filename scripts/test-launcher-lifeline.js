/**
 * Testes da T5.6 — lado do backend do launcher (FASE_5 §6.1):
 * - KARAOKE_STDIN_LIFELINE=1 → runtimePaths.stdinLifeline
 * - backend real iniciado como o Karaoke.exe o inicia: fechar o stdin faz o processo sair com 0
 * - sem a variável, fechar o stdin não derruba o servidor (dev: `npm start` num terminal)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveRuntimePaths } from "../backend/utils/runtimePaths.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function cleanEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("KARAOKE_")) env[key] = value;
  }
  return { ...env, ...extra };
}

async function startBackend(extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "karaoke-lifeline-"));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, "backend", "server.js")], {
    cwd: ROOT,
    env: cleanEnv({ KARAOKE_DATA_DIR: dataDir, KARAOKE_PORT: String(port), ...extraEnv }),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));

  const deadline = Date.now() + 15000;
  while (!output.includes("ativo em") && Date.now() < deadline && child.exitCode === null) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(output, /ativo em/, `backend não subiu:\n${output}`);
  return {
    child,
    port,
    output: () => output,
    cleanup: () => {
      if (child.exitCode === null) child.kill();
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function waitExit(child, ms) {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test("KARAOKE_STDIN_LIFELINE=1 liga stdinLifeline; ausente ou outro valor, desligado", () => {
  assert.equal(resolveRuntimePaths({ KARAOKE_STDIN_LIFELINE: "1" }).stdinLifeline, true);
  assert.equal(resolveRuntimePaths({}).stdinLifeline, false);
  assert.equal(resolveRuntimePaths({ KARAOKE_STDIN_LIFELINE: "0" }).stdinLifeline, false);
});

test("Launcher fecha o stdin → backend encerra sozinho com código 0, mesmo com conexão keep-alive aberta", async () => {
  const backend = await startBackend({ KARAOKE_STDIN_LIFELINE: "1" });
  try {
    // Conexão keep-alive como a do navegador: não pode segurar o encerramento.
    const res = await fetch(`http://127.0.0.1:${backend.port}/api/config`, { headers: { connection: "keep-alive" } });
    assert.equal(res.status, 200);

    backend.child.stdin.end();
    const code = await waitExit(backend.child, 5000);
    assert.equal(code, 0, `saída inesperada:\n${backend.output()}`);
    assert.match(backend.output(), /Launcher encerrou/);
  } finally {
    backend.cleanup();
  }
});

test("Sem KARAOKE_STDIN_LIFELINE (dev), fechar o stdin não derruba o servidor", async () => {
  const backend = await startBackend({});
  try {
    backend.child.stdin.end();
    assert.equal(await waitExit(backend.child, 800), null, "servidor de dev não pode cair ao fechar o stdin");
    const res = await fetch(`http://127.0.0.1:${backend.port}/api/config`);
    assert.equal(res.status, 200);
  } finally {
    backend.cleanup();
  }
});
