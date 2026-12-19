/**
 * Testes da T5.12 — perfil de alto desempenho (Roformer na GPU via DirectML). O ponto central:
 * o perfil padrão não muda. O build alto em si (worker com torch-directml, ~900 MB de modelo)
 * é validado manualmente.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getVenvPaths, ROOT_DIR } from "./lib/venvPaths.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const ROFORMER = "mel_band_roformer_karaoke_gabox.ckpt";

test("config.override.alto.json = override padrão + GPU, Roformer e timeout maior", () => {
  const padrao = JSON.parse(read("packaging/portable/config.override.json"));
  const alto = JSON.parse(read("packaging/portable/config.override.alto.json"));
  assert.deepEqual(padrao.worker, { device: "cpu" }, "o override do perfil padrão não pode mudar");
  assert.deepEqual(alto, {
    ...padrao,
    worker: { device: "directml", separation_model: ROFORMER, step_timeout_seconds: 1800 },
  });
  const defaults = JSON.parse(read("config/default.json"));
  for (const key of Object.keys(alto.worker)) {
    assert.ok(key in defaults.worker, `worker.${key} não existe em config/default.json`);
  }
});

test("requisitos do alto = os do padrão trocando só os pacotes de GPU (nunca os dois onnxruntime)", () => {
  const pins = (rel) =>
    read(rel)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  const padrao = pins("worker/setup/requirements-win-portable.txt");
  const alto = pins("worker/setup/requirements-win-portable-alto.txt");
  const removed = padrao.filter((p) => !alto.includes(p)).sort();
  const added = alto.filter((p) => !padrao.includes(p)).sort();
  assert.deepEqual(removed, ["onnxruntime==1.32.0", "torch==2.15.0", "torchvision==0.29.2"]);
  assert.deepEqual(added, [
    "onnxruntime-directml==1.24.4",
    "torch-directml==0.2.5.dev240914",
    "torch==2.4.1",
    "torchvision==0.19.1",
  ]);
  assert.ok(!alto.some((p) => p.startsWith("onnxruntime==")));
});

test("build-portable.cmd continua sem perfil; build-portable-alto.cmd passa -Perfil alto", () => {
  const padrao = read("build-portable.cmd");
  assert.ok(!/-Perfil/.test(padrao), "o .cmd padrão não pode escolher perfil");
  const alto = read("build-portable-alto.cmd");
  assert.ok(alto.includes("\r\n"), ".cmd precisa de CRLF");
  assert.match(alto, /packaging\\build-portable\.ps1" -IncludeCache -IncludeData -Zip -Perfil alto %\*/);
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts["build:portable"], "build-portable.cmd");
  assert.equal(pkg.scripts["build:portable:alto"], "build-portable-alto.cmd");
});

test("build-portable.ps1: perfil padrão por omissão e tudo do alto separado (pasta, venv, worker, zip)", () => {
  const ps1 = read("packaging/build-portable.ps1");
  assert.match(ps1, /\[ValidateSet\('padrao', 'alto'\)\]\s*\[string\]\$Perfil = 'padrao'/);
  assert.match(ps1, /'Karaoke-Alto'.*'Karaoke'/);
  assert.match(ps1, /"venv-win\$ProfileSuffix/);
  assert.match(ps1, /"worker-dist\$ProfileSuffix"/);
  assert.match(ps1, /requirements-win-portable\$ProfileSuffix\.txt/);
  assert.match(ps1, /config\.override\.alto\.json/);
  const worker = read("packaging/worker/build-worker.ps1");
  assert.match(worker, /\[ValidateSet\('padrao', 'alto'\)\]\[string\]\$Perfil = 'padrao'/);
  assert.match(worker, /\$AcceleratorProfile = if \(\$Alto\) \{ 'directml' \} else \{ 'cpu' \}/);
});

test("worker: tentativas de separação (padrão = uma só; alto = GPU com volta para KARA2 e CPU)", (t) => {
  const venv = getVenvPaths(ROOT_DIR);
  if (!venv.hasVenv) {
    t.skip("worker/.venv não encontrado");
    return;
  }
  const code = [
    "import json",
    "from karaoke_worker.steps.separate import separation_attempts, MODEL_PARAMS, FALLBACK_MODEL",
    "print(json.dumps({",
    "  'cpu': separation_attempts('UVR_MDXNET_KARA_2.onnx', 'cpu'),",
    "  'auto_roformer_cpu': separation_attempts('" + ROFORMER + "', 'cpu'),",
    "  'alto': separation_attempts('" + ROFORMER + "', 'directml'),",
    "  'alto_kara': separation_attempts('UVR_MDXNET_KARA_2.onnx', 'directml'),",
    "  'params': MODEL_PARAMS, 'fallback': FALLBACK_MODEL}))",
  ].join("\n");
  const out = JSON.parse(
    execFileSync(venv.pythonBin, ["-c", code], { cwd: path.join(ROOT, "worker"), encoding: "utf8" }).trim().split(/\r?\n/).pop()
  );
  assert.deepEqual(out.cpu, [["UVR_MDXNET_KARA_2.onnx", "cpu"]]);
  assert.deepEqual(out.auto_roformer_cpu, [[ROFORMER, "cpu"]]);
  assert.deepEqual(out.alto, [
    [ROFORMER, "directml"],
    ["UVR_MDXNET_KARA_2.onnx", "directml"],
    ["UVR_MDXNET_KARA_2.onnx", "cpu"],
  ]);
  assert.deepEqual(out.alto_kara, [
    ["UVR_MDXNET_KARA_2.onnx", "directml"],
    ["UVR_MDXNET_KARA_2.onnx", "cpu"],
  ]);
  assert.equal(out.fallback, "UVR_MDXNET_KARA_2.onnx");
  assert.equal(out.params[ROFORMER].mdxc_params.overlap, 2);
  assert.ok(!("UVR_MDXNET_KARA_2.onnx" in out.params), "o modelo do perfil padrão não recebe ajustes");
});
