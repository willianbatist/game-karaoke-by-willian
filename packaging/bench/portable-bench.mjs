/**
 * Medição de desempenho da versão portátil (FASE_5 T5.9). Vai dentro da pasta portátil
 * (tools\) e roda com o node.exe dela — no notebook fraco basta "tools\Medir-desempenho.cmd".
 *
 *   node portable-bench.mjs [opções]
 *     --root <pasta>          pasta do Karaoke (padrão: a pasta acima de tools\)
 *     --affinity <máscara>    abre o Karaoke.exe preso a estes processadores lógicos (hex,
 *                             ex.: F = 4 threads) — simula uma CPU menor numa máquina forte
 *     --query "<busca>"       música a preparar (escolhe um vídeo novo de 3–5 min)
 *     --video <id>            ou um vídeo específico
 *     --skip-prepare          não prepara música nova
 *     --sample-minutes <n>    depois das medições, amostra a RAM por n minutos enquanto você
 *                             joga (com e sem vídeo) — anote o que fez em cada trecho
 *     --close                 fecha o Karaoke ao terminar (só se foi este script que o abriu)
 *
 * Mede: abertura até o jogo responder, gravação no disco da pasta (pendrive x SSD), preparo de
 * uma música (tempo por etapa, pico de RAM do worker, memória livre mínima do sistema), retorno
 * do microfone (latência informada) e, opcionalmente, RAM durante o jogo.
 * Relatório: data\logs\bench-<data>.json (+ resumo na tela).
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
}
const flag = (name) => process.argv.includes(`--${name}`);

const ROOT = path.resolve(arg("root", path.join(here, "..")));
const EXE = path.join(ROOT, "Karaoke.exe");
const LOGS = path.join(ROOT, "data", "logs");
const QUERY = arg("query", "tim maia gostava tanto de você");
const VIDEO = arg("video");
const AFFINITY = arg("affinity");
const SAMPLE_MIN = Number(arg("sample-minutes", 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (bytes) => Math.round(bytes / 2 ** 20);

function readPort() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(ROOT, "data", "config.override.json"), "utf8"));
    return Number(o?.server?.port) || 37800;
  } catch {
    return 37800;
  }
}
const BASE = `http://127.0.0.1:${readPort()}`;

async function api(method, url, body, timeoutMs = 60_000) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${url} → HTTP ${res.status} ${data?.error?.message ?? ""}`.trim());
  return data;
}

async function isUp() {
  try {
    await api("GET", "/api/config", null, 1500);
    return true;
  } catch {
    return false;
  }
}

// node.exe só conta se for o do Karaoke (runtime\node.exe da pasta, exceto este script): a
// máquina pode ter outros node rodando. Preenchido depois da abertura.
let karaokeNodePids = null;
async function findKaraokeNodePids() {
  // A comparação de caminho é feita dentro do PowerShell: a saída dele usa a página de código do
  // console (não UTF-8), e um caminho com acento ("Área de Trabalho") nunca bateria aqui. O
  // caminho entra por variável de ambiente (Unicode) e só PIDs (ASCII) voltam.
  const query =
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | " +
    "Where-Object { $_.ExecutablePath -and $_.ExecutablePath -eq $env:KARAOKE_BENCH_NODE } | " +
    "ForEach-Object { $_.ProcessId }";
  const { stdout } = await execFileP("powershell.exe", ["-NoProfile", "-Command", query], {
    windowsHide: true,
    env: { ...process.env, KARAOKE_BENCH_NODE: path.join(ROOT, "runtime", "node.exe") },
  });
  return new Set(
    stdout
      .split(/\r?\n/)
      .map((l) => Number(l.trim()))
      .filter((pid) => pid > 0 && pid !== process.pid)
  );
}

// O navegador abre o jogo no perfil normal do usuário (sem --user-data-dir), então os processos
// se misturam com outras janelas: a RAM do jogo é estimada pelo aumento sobre a medida de antes.
const BROWSERS = ["chrome.exe", "msedge.exe"];
const browserTotal = (m) => BROWSERS.reduce((sum, b) => sum + (m[b] ?? 0), 0);
let browserBaseline = null;

/** Memória (working set, MB) por nome de processo, via tasklist (barato, sem PowerShell). */
async function processMemory(names) {
  const { stdout } = await execFileP("tasklist", ["/fo", "csv", "/nh"], { windowsHide: true, maxBuffer: 8 * 2 ** 20 });
  const totals = Object.fromEntries(names.map((n) => [n, 0]));
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.match(/"([^"]*)"/g)?.map((c) => c.slice(1, -1));
    if (!cols || cols.length < 5) continue;
    const name = cols[0].toLowerCase();
    if (name === "node.exe" && karaokeNodePids && !karaokeNodePids.has(Number(cols[1]))) continue;
    if (name in totals) totals[name] += Number(cols[4].replace(/[^\d]/g, "")) / 1024; // "123.456 K"
  }
  for (const k of Object.keys(totals)) totals[k] = Math.round(totals[k]);
  return totals;
}

const report = {
  started_at: new Date().toISOString(),
  root: ROOT,
  machine: {
    cpu: os.cpus()[0]?.model?.trim(),
    logical_cpus: os.cpus().length,
    affinity: AFFINITY,
    ram_gb: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    windows: os.release(),
  },
  results: {},
};
const R = report.results;
function say(msg) {
  console.log(msg);
}

// --- 1. Abertura --------------------------------------------------------------------------
let startedByUs = false;
if (await isUp()) {
  say("O Karaoke já estava aberto: abertura não medida (feche-o e rode de novo para medir).");
  R.startup = { measured: false };
} else {
  browserBaseline = browserTotal(await processMemory(BROWSERS));
  say(`Abrindo ${EXE}${AFFINITY ? ` (afinidade ${AFFINITY})` : ""}...`);
  const t0 = Date.now();
  if (AFFINITY) {
    // Os filhos (node, worker, mic-monitor) herdam a afinidade do Karaoke.exe.
    spawn("cmd.exe", ["/c", `start "" /affinity ${AFFINITY} "${EXE}"`], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      windowsVerbatimArguments: true,
    }).unref();
  } else {
    spawn(EXE, [], { detached: true, stdio: "ignore" }).unref();
  }
  startedByUs = true;
  while (!(await isUp())) {
    if (Date.now() - t0 > 120_000) throw new Error("o Karaoke não respondeu em 2 min");
    await sleep(100);
  }
  const backendMs = Date.now() - t0;
  const page = await fetch(`${BASE}/`);
  await page.text();
  const pageMs = Date.now() - t0;
  // health roda o doctor do worker (1ª vez num PC: o antivírus examina o worker)
  const th = Date.now();
  const health = await api("GET", "/api/health", null, 180_000);
  R.startup = {
    measured: true,
    backend_ready_ms: backendMs,
    page_ready_ms: pageMs,
    first_health_ms: Date.now() - th,
    health_status: health.status,
  };
  say(`  servidor pronto em ${(backendMs / 1000).toFixed(1)} s; página em ${(pageMs / 1000).toFixed(1)} s; 1º health ${(R.startup.first_health_ms / 1000).toFixed(1)} s (${health.status})`);
}

karaokeNodePids = await findKaraokeNodePids().catch(() => null);

// --- 2. Disco da pasta --------------------------------------------------------------------
{
  const file = path.join(ROOT, "data", `.bench-${process.pid}.tmp`);
  const chunk = Buffer.alloc(4 * 2 ** 20, 7);
  const total = 256 * 2 ** 20;
  const t0 = process.hrtime.bigint();
  const fd = fs.openSync(file, "w");
  for (let written = 0; written < total; written += chunk.length) fs.writeSync(fd, chunk);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  const secs = Number(process.hrtime.bigint() - t0) / 1e9;
  fs.rmSync(file, { force: true });
  R.disk = { write_mb_s: Math.round(256 / secs) };
  say(`Disco da pasta: gravação ${R.disk.write_mb_s} MB/s (256 MB com fsync)`);
}

// --- 3. Preparo de uma música -------------------------------------------------------------
if (!flag("skip-prepare")) {
  let pick;
  if (VIDEO) {
    // Vídeo fixo: se já estiver na Biblioteca, apaga para medir o preparo completo de novo.
    const library = await api("GET", "/api/songs");
    const existing = (library.songs ?? library).find((s) => s.videoId === VIDEO);
    if (existing) {
      await api("DELETE", `/api/songs/${encodeURIComponent(VIDEO)}`);
      say(`  (${VIDEO} já estava pronto: apagado para medir de novo)`);
    }
    pick = { videoId: VIDEO, title: existing?.title ?? VIDEO, duration: existing?.duration ?? null };
  } else {
    const library = await api("GET", "/api/songs");
    const known = new Set((library.songs ?? library).map((s) => s.videoId));
    const search = await api("GET", `/api/search?q=${encodeURIComponent(QUERY)}`, null, 120_000);
    pick = (search.results ?? []).find((r) => !known.has(r.videoId) && r.duration >= 180 && r.duration <= 300);
    if (!pick) throw new Error(`busca "${QUERY}" sem vídeo novo de 3–5 min (use --video <id>)`);
  }
  say(`Preparando "${pick.title}" (${pick.duration ?? "?"} s)...`);
  const t0 = Date.now();
  const prep = await api("POST", "/api/prepare", { videoId: pick.videoId, title: pick.title, channel: pick.channel, duration: pick.duration });
  const steps = {};
  let peakWorker = 0;
  let peakFfmpeg = 0;
  let minFree = os.freemem();
  let job = { state: prep.status };
  let current = null;
  while (prep.status !== "ready" && !["ready", "failed", "canceled"].includes(job.state)) {
    await sleep(1000);
    const mem = await processMemory(["karaoke-worker.exe", "ffmpeg.exe"]);
    peakWorker = Math.max(peakWorker, mem["karaoke-worker.exe"]);
    peakFfmpeg = Math.max(peakFfmpeg, mem["ffmpeg.exe"]);
    minFree = Math.min(minFree, os.freemem());
    job = await api("GET", `/api/jobs/${encodeURIComponent(prep.jobId)}`);
    const step = job.state === "running" ? job.step : job.state;
    if (step !== current) {
      const now = Date.now();
      if (current) steps[current].s = Math.round((now - steps[current].t0) / 1000);
      if (step && job.state === "running") steps[step] = { t0: now };
      say(`  ${step} (${Math.round((now - t0) / 1000)} s)`);
      current = job.state === "running" ? step : null;
    }
  }
  const totalS = Math.round((Date.now() - t0) / 1000);
  R.prepare = {
    videoId: pick.videoId,
    title: pick.title,
    duration_s: pick.duration,
    state: job.state,
    total_s: totalS,
    steps_s: Object.fromEntries(Object.entries(steps).map(([k, v]) => [k, v.s ?? null])),
    device: job.device ?? null,
    peak_worker_mb: peakWorker,
    peak_ffmpeg_mb: peakFfmpeg,
    min_free_system_mb: mb(minFree),
    realtime_factor: pick.duration ? Math.round((totalS / pick.duration) * 100) / 100 : null,
  };
  say(`  ${job.state} em ${totalS} s; pico de RAM do worker ${peakWorker} MB; memória livre mínima ${mb(minFree)} MB`);
}

// --- 4. Retorno do microfone --------------------------------------------------------------
try {
  const devices = await api("GET", "/api/monitor/devices");
  if (devices.inputs?.length) {
    const st = await api("POST", "/api/monitor/start", { gain: 0 });
    await sleep(3000);
    const live = await api("GET", "/api/monitor/status");
    await api("POST", "/api/monitor/stop");
    R.mic_monitor = {
      engine: st.engine,
      mode: st.mode,
      start_latency_ms: st.latency_ms,
      live_latency_ms: live.live?.latency_ms ?? null,
      period_ms: st.period_ms,
      underruns: live.live?.underruns ?? null,
    };
    say(`Retorno do microfone: ${st.engine}/${st.mode}, atraso estimado ${R.mic_monitor.live_latency_ms ?? st.latency_ms} ms`);
  } else {
    R.mic_monitor = { skipped: "sem microfone" };
  }
} catch (err) {
  R.mic_monitor = { error: err.message };
}

// --- 5. RAM durante o jogo (manual) -------------------------------------------------------
const TRACKED = ["karaoke.exe", "node.exe", "karaoke-worker.exe", "chrome.exe", "msedge.exe"];
const gameMemory = (m) => ({
  "karaoke.exe": m["karaoke.exe"],
  "node.exe": m["node.exe"],
  "karaoke-worker.exe": m["karaoke-worker.exe"],
  navegador_total: browserTotal(m),
  navegador_do_jogo: browserBaseline === null ? null : Math.max(0, browserTotal(m) - browserBaseline),
});
R.browser_baseline_mb = browserBaseline;
R.idle_memory_mb = gameMemory(await processMemory(TRACKED));
const im = R.idle_memory_mb;
say(
  `RAM parado: Karaoke.exe ${im["karaoke.exe"]} MB, servidor ${im["node.exe"]} MB, worker ${im["karaoke-worker.exe"]} MB, ` +
    `navegador +${im.navegador_do_jogo ?? "?"} MB (total ${im.navegador_total} MB)`
);
if (SAMPLE_MIN > 0) {
  say(`\nAmostrando a RAM por ${SAMPLE_MIN} min. Jogue uma música COM vídeo e depois SEM vídeo e anote os horários.`);
  const samples = [];
  const end = Date.now() + SAMPLE_MIN * 60_000;
  while (Date.now() < end) {
    const m = await processMemory(TRACKED);
    samples.push({ t: new Date().toISOString().slice(11, 19), free_mb: mb(os.freemem()), ...gameMemory(m) });
    await sleep(5000);
  }
  R.memory_samples = samples;
  const peak = (k) => Math.max(...samples.map((s) => s[k]));
  say(`  pico: navegador +${peak("navegador_do_jogo")} MB, node ${peak("node.exe")} MB; livre mínimo ${Math.min(...samples.map((s) => s.free_mb))} MB`);
}

report.finished_at = new Date().toISOString();
fs.mkdirSync(LOGS, { recursive: true });
const out = path.join(LOGS, `bench-${report.started_at.replace(/[:.]/g, "-")}.json`);
fs.writeFileSync(out, JSON.stringify(report, null, 2));
say(`\nRelatório: ${out}`);

if (flag("close") && startedByUs) {
  await execFileP("taskkill", ["/im", "Karaoke.exe", "/f"], { windowsHide: true }).catch(() => {});
  say("Karaoke fechado.");
}
