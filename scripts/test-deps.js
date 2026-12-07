/**
 * Testes da T5.4 — packaging/lib/Get-Dependencies.ps1 (FASE_5_BUILD_PORTATIL_WINDOWS.md §6.5).
 * Usa URLs file:// locais (sem rede): download + SHA-256, reaproveitamento, hash errado,
 * arquivo em cache corrompido, extração seletiva de zip e destino fora da pasta de saída.
 * Só roda no Windows (o script é PowerShell e faz parte do build portátil).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ROOT_DIR } from "./lib/venvPaths.js";

const SCRIPT = path.join(ROOT_DIR, "packaging", "lib", "Get-Dependencies.ps1");
const isWindows = process.platform === "win32";

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function runPowerShell(args) {
  // Bypass só neste processo filho, para o script do próprio repositório (como o build-portable.cmd)
  return spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args],
    { encoding: "utf8" }
  );
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "karaoke-deps-test-"));
  const source = path.join(root, "source");
  fs.mkdirSync(path.join(source, "pkg", "bin"), { recursive: true });
  fs.writeFileSync(path.join(source, "pkg", "bin", "tool.exe"), "binario-falso");
  fs.writeFileSync(path.join(source, "pkg", "LICENSE"), "licenca");
  fs.writeFileSync(path.join(source, "pkg", "extra.txt"), "nao deve ser extraido");
  const single = path.join(root, "single.exe");
  fs.writeFileSync(single, "executavel-avulso");

  const zip = path.join(root, "pkg.zip");
  const zipResult = runPowerShell([
    "-Command",
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory('${source}', '${zip}')`,
  ]);
  assert.equal(zipResult.status, 0, zipResult.stderr);

  return { root, zip, single, downloads: path.join(root, "downloads"), out: path.join(root, "out") };
}

function writeDeps(fx, overrides = {}) {
  const deps = {
    schema: 1,
    downloads: [
      {
        name: "pacote",
        version: "1.0",
        url: pathToFileURL(fx.zip).href,
        sha256: overrides.zipSha ?? sha256(fx.zip),
        type: "zip",
        extract: [
          { from: "pkg/bin/tool.exe", to: overrides.zipTo ?? "bin/tool.exe" },
          { from: "pkg/LICENSE", to: "licenses/pacote-LICENSE.txt" },
        ],
      },
      {
        name: "avulso",
        version: "2.0",
        url: pathToFileURL(fx.single).href,
        sha256: overrides.singleSha ?? sha256(fx.single),
        type: "file",
        to: "bin/single.exe",
      },
    ],
    system_files: [],
  };
  const file = path.join(fx.root, "deps.json");
  fs.writeFileSync(file, JSON.stringify(deps, null, 2));
  return file;
}

function runDeps(fx, depsFile) {
  return runPowerShell([
    "-File", SCRIPT,
    "-DepsFile", depsFile,
    "-DownloadDir", fx.downloads,
    "-OutDir", fx.out,
    "-SkipSystemFiles",
  ]);
}

test("Get-Dependencies: baixa, verifica, extrai só o pedido e reaproveita na 2ª execução", { skip: !isWindows }, (t) => {
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const depsFile = writeDeps(fx);

  const first = runDeps(fx, depsFile);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.equal(fs.readFileSync(path.join(fx.out, "bin", "tool.exe"), "utf8"), "binario-falso");
  assert.equal(fs.readFileSync(path.join(fx.out, "bin", "single.exe"), "utf8"), "executavel-avulso");
  assert.ok(fs.existsSync(path.join(fx.out, "licenses", "pacote-LICENSE.txt")));
  assert.ok(!fs.existsSync(path.join(fx.out, "extra.txt")) && !fs.existsSync(path.join(fx.out, "pkg")));

  const manifest = JSON.parse(fs.readFileSync(path.join(fx.out, "deps-manifest.json"), "utf8"));
  assert.deepEqual(manifest.dependencies.map((d) => d.name), ["pacote", "avulso"]);

  const second = runDeps(fx, depsFile);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /pacote 1\.0: já baixado/);
  assert.match(second.stdout, /avulso 2\.0: já baixado/);
});

test("Get-Dependencies: SHA-256 errado falha e não deixa arquivo baixado nem extraído", { skip: !isWindows }, (t) => {
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const depsFile = writeDeps(fx, { zipSha: "0".repeat(64) });

  const result = runDeps(fx, depsFile);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /SHA-256 inválido para pacote/);
  assert.deepEqual(fs.readdirSync(fx.downloads), []);
  assert.ok(!fs.existsSync(path.join(fx.out, "bin", "tool.exe")));
});

test("Get-Dependencies: arquivo em cache corrompido é baixado de novo", { skip: !isWindows }, (t) => {
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const depsFile = writeDeps(fx);
  fs.mkdirSync(fx.downloads, { recursive: true });
  fs.writeFileSync(path.join(fx.downloads, "single.exe"), "adulterado");

  const result = runDeps(fx, depsFile);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /avulso: arquivo em cache com SHA-256 diferente/);
  assert.equal(sha256(path.join(fx.downloads, "single.exe")), sha256(fx.single));
});

test("Get-Dependencies: destino fora da pasta de saída é recusado", { skip: !isWindows }, (t) => {
  const fx = makeFixture();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const depsFile = writeDeps(fx, { zipTo: "../fora.exe" });

  const result = runDeps(fx, depsFile);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /Destino fora da pasta de saída/);
  assert.ok(!fs.existsSync(path.join(fx.root, "fora.exe")));
});

test("deps.json do projeto: schema válido, URLs https e SHA-256 com 64 hex", () => {
  const deps = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "packaging", "deps.json"), "utf8"));
  assert.equal(deps.schema, 1);
  const names = deps.downloads.map((d) => d.name);
  assert.deepEqual(names.sort(), ["ffmpeg", "node", "yt-dlp"]);
  for (const dep of deps.downloads) {
    assert.match(dep.url, /^https:\/\//, dep.name);
    assert.match(dep.sha256, /^[0-9a-f]{64}$/, dep.name);
    assert.ok(dep.sha256_source, `${dep.name} sem sha256_source`);
    const targets = dep.type === "zip" ? dep.extract.map((e) => e.to) : [dep.to];
    for (const to of targets) assert.ok(!to.includes(".."), `${dep.name}: ${to}`);
  }
});
