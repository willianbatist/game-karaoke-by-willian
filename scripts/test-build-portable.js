/**
 * Testes da T5.7 — arquivos do build portátil (FASE_5 §6.6 e §6.7). O build em si (PyInstaller,
 * dotnet publish, ~1,3 GB) é validado manualmente; aqui ficam as garantias que não precisam dele.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { deepMerge } from "../backend/utils/configLoader.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("config.override.json do portátil: porta 37800, sem limpeza automática, worker em CPU, janela de app", () => {
  const override = JSON.parse(read("packaging/portable/config.override.json"));
  assert.deepEqual(override, {
    server: { port: 37800 },
    cache: { auto_cleanup: false, max_size_gb: 50 },
    worker: { device: "cpu" },
    launcher: { app_window: true },
  });

  // Só sobrescreve chaves que existem no default (exceto o bloco do launcher, lido pelo Karaoke.exe)
  const defaults = JSON.parse(read("config/default.json"));
  for (const [block, values] of Object.entries(override)) {
    if (block === "launcher") continue;
    for (const key of Object.keys(values)) {
      assert.ok(key in (defaults[block] ?? {}), `${block}.${key} não existe em config/default.json`);
    }
  }
  const merged = deepMerge(defaults, override);
  assert.equal(merged.cache.auto_cleanup, false);
  assert.equal(merged.worker.separation_model, defaults.worker.separation_model, "merge não pode perder o modelo");
});

test("LEIA-ME.txt tem os marcadores de versão/variante e as instruções essenciais", () => {
  const readme = read("packaging/portable/LEIA-ME.txt");
  assert.match(readme, /\{\{VERSION\}\}/);
  assert.match(readme, /\{\{VARIANT\}\}/);
  for (const needle of ["Karaoke.exe", "Sair", "Privacidade e segurança", "--selftest", "37800"]) {
    assert.ok(readme.includes(needle), `LEIA-ME sem "${needle}"`);
  }
});

test("build-portable.cmd chama o script com os parâmetros padrão e repassa os extras", () => {
  const cmd = read("build-portable.cmd");
  assert.match(cmd, /packaging\\build-portable\.ps1" -IncludeCache -IncludeData -Zip %\*/);
  assert.match(cmd, /exit \/b %ERRORLEVEL%/);
  assert.ok(cmd.includes("\r\n"), ".cmd precisa de CRLF");

  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts["build:portable"], "build-portable.cmd");
});

test("Scripts .ps1 do build em UTF-8 com BOM (o PowerShell 5.1 lê sem BOM como ANSI)", () => {
  for (const rel of ["packaging/build-portable.ps1", "packaging/lib/Get-Dependencies.ps1", "packaging/worker/build-worker.ps1"]) {
    const bytes = fs.readFileSync(path.join(ROOT, rel));
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} sem BOM`);
  }
});

test("dist/ e packaging/build/ ficam fora do Git", () => {
  const ignore = read(".gitignore").split(/\r?\n/);
  for (const entry of ["dist/", "packaging/build/", "packaging/.downloads/"]) {
    assert.ok(ignore.includes(entry), `.gitignore sem ${entry}`);
  }
});
