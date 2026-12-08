/**
 * Checagens automáticas da T5.8 (FASE_5 §6.8), rodadas pelo node.exe da própria pasta portátil
 * depois que o Karaoke.exe abriu: o que dá para verificar sem uma pessoa cantando.
 *
 *   node sandbox-check.mjs <pasta do Karaoke> <pasta de resultados> [--skip-prepare]
 *
 * Grava <resultados>/sandbox-report.json. Código 0 = tudo ok.
 * Variáveis opcionais: KARAOKE_CHECK_QUERY (busca da música nova), KARAOKE_CHECK_PREPARE_MIN.
 */

import fs from "node:fs";
import path from "node:path";

const [karaokeDir, resultsDir] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const skipPrepare = process.argv.includes("--skip-prepare");
if (!karaokeDir || !resultsDir) {
  console.error("uso: node sandbox-check.mjs <pasta do Karaoke> <pasta de resultados> [--skip-prepare]");
  process.exit(2);
}

const BASE = `http://127.0.0.1:${readPort()}`;
const QUERY = process.env.KARAOKE_CHECK_QUERY || "parabéns a você música infantil";
const PREPARE_TIMEOUT_MS = Number(process.env.KARAOKE_CHECK_PREPARE_MIN || 30) * 60_000;
const checks = [];
const started = Date.now();

function readPort() {
  try {
    const override = JSON.parse(fs.readFileSync(path.join(karaokeDir, "data", "config.override.json"), "utf8"));
    return Number(override?.server?.port) || 37800;
  } catch {
    return 37800;
  }
}

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(resultsDir, "sandbox-check.log"), `${line}\n`);
  } catch {
    /* resultados indisponíveis: segue só no console */
  }
}

async function check(id, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    checks.push({ id, status: "ok", detail, ms: Date.now() - t0 });
    log(`ok    ${id}: ${JSON.stringify(detail)}`);
  } catch (err) {
    checks.push({ id, status: "fail", detail: String(err?.message ?? err), ms: Date.now() - t0 });
    log(`FALHA ${id}: ${err?.message ?? err}`);
  }
}

async function api(method, url, body, timeoutMs = 60_000) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${url} → HTTP ${res.status} ${data?.error?.code ?? ""} ${data?.error?.message ?? ""}`.trim());
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(resultsDir, { recursive: true });
log(`checagens em ${BASE} (pasta ${karaokeDir})`);

await check("backend_up", async () => {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      await api("GET", "/api/config", null, 2000);
      return "respondendo";
    } catch {
      await sleep(500);
    }
  }
  throw new Error("backend não respondeu em 90 s (o Karaoke.exe abriu?)");
});

await check("health", async () => {
  // 1ª execução num Windows novo: o antivírus examina o worker e o doctor pode estourar o tempo
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    const h = await api("GET", attempt === 1 ? "/api/health" : "/api/health?refresh=1", null, 120_000);
    if (h.status === "ok") return { status: h.status, mode: h.mode, mic_monitor: h.mic_monitor, tentativas: attempt };
    log(`health "${h.status}" (tentativa ${attempt}); aguardando 15 s`);
    await sleep(15_000);
  }
  throw new Error("health continuou degraded");
});

await check("frontend", async () => {
  const res = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(10_000) });
  const html = await res.text();
  if (!res.ok || !html.includes("<html")) throw new Error(`GET / → HTTP ${res.status}`);
  return `HTTP ${res.status}, ${html.length} bytes`;
});

let librarySongs = [];
await check("biblioteca", async () => {
  const data = await api("GET", "/api/songs");
  librarySongs = data.songs ?? data;
  if (!Array.isArray(librarySongs) || librarySongs.length === 0) throw new Error("nenhuma música embutida");
  const first = librarySongs[0];
  const res = await fetch(`${BASE}/api/songs/${encodeURIComponent(first.videoId)}/files/instrumental.flac`, {
    headers: { range: "bytes=0-1023" },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status !== 206 && res.status !== 200) throw new Error(`áudio → HTTP ${res.status}`);
  return `${librarySongs.length} músicas; áudio de "${first.title}" servido (HTTP ${res.status})`;
});

await check("navegador", async () => {
  const logFile = path.join(karaokeDir, "data", "logs", "launcher.log");
  const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split(/\r?\n/) : [];
  const line = lines.reverse().find((l) => l.includes("navegador:"));
  if (!line) throw new Error("launcher.log sem registro de navegador");
  return line.slice(line.indexOf("navegador:"));
});

await check("retorno_microfone", async () => {
  const devices = await api("GET", "/api/monitor/devices");
  if (!devices.inputs?.length) return `sem microfone no sistema (${devices.outputs?.length ?? 0} saídas): retorno não testável aqui`;
  const st = await api("POST", "/api/monitor/start", { gain: 0 });
  await sleep(2000);
  const live = await api("GET", "/api/monitor/status");
  await api("POST", "/api/monitor/stop");
  return {
    entradas: devices.inputs.length,
    saidas: devices.outputs.length,
    motor: st.engine,
    modo: st.mode,
    latencia_ms: live.live?.latency_ms ?? st.latency_ms,
    underruns: live.live?.underruns ?? null,
  };
});

if (!skipPrepare) {
  await check("preparar_musica_nova", async () => {
    const search = await api("GET", `/api/search?q=${encodeURIComponent(QUERY)}`, null, 120_000);
    const known = new Set(librarySongs.map((s) => s.videoId));
    const candidates = (search.results ?? [])
      .filter((r) => !known.has(r.videoId) && Number(r.duration) >= 30 && Number(r.duration) <= 240)
      .sort((a, b) => a.duration - b.duration);
    if (!candidates.length) throw new Error(`busca "${QUERY}" sem vídeo novo de 30–240 s`);
    const pick = candidates[0];
    log(`preparando ${pick.videoId} "${pick.title}" (${pick.duration} s)`);

    const t0 = Date.now();
    const prep = await api("POST", "/api/prepare", { videoId: pick.videoId, title: pick.title, channel: pick.channel, duration: pick.duration });
    if (prep.status === "ready") return `${pick.videoId} já estava pronto`;
    let job;
    let lastStep = "";
    while (Date.now() - t0 < PREPARE_TIMEOUT_MS) {
      await sleep(5000);
      job = await api("GET", `/api/jobs/${encodeURIComponent(prep.jobId)}`);
      const step = `${job.state}/${job.step ?? "-"}`;
      if (step !== lastStep) {
        log(`  job ${step} ${job.percent ?? ""}% (${Math.round((Date.now() - t0) / 1000)} s)`);
        lastStep = step;
      }
      if (["ready", "failed", "canceled"].includes(job.state)) break;
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    if (job?.state !== "ready") throw new Error(`job terminou em "${job?.state}" após ${secs} s: ${JSON.stringify(job?.error ?? job)}`);
    return { videoId: pick.videoId, titulo: pick.title, duracao_s: pick.duration, preparo_s: secs, device: job.device ?? null };
  });
}

const ok = checks.every((c) => c.status === "ok");
const report = {
  ok,
  started_at: new Date(started).toISOString(),
  total_s: Math.round((Date.now() - started) / 1000),
  machine: { cpus: (await import("node:os")).cpus().length, mem_gb: Math.round((await import("node:os")).totalmem() / 2 ** 30) },
  checks,
};
fs.writeFileSync(path.join(resultsDir, "sandbox-report.json"), JSON.stringify(report, null, 2));
log(ok ? "TUDO OK" : "HÁ FALHAS — veja sandbox-report.json");
process.exit(ok ? 0 : 1);
