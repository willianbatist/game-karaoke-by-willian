/**
 * Testes da T5.9 — ferramenta de medição que vai na pasta portátil (packaging/bench → tools\).
 * A medição em si (abre o Karaoke, prepara uma música) é manual; aqui fica o que não precisa dela.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("Medir-desempenho.cmd: CRLF, roda o node.exe da pasta a partir da raiz e amostra a RAM do jogo", () => {
  const cmd = read("packaging/bench/Medir-desempenho.cmd");
  assert.ok(!/[^\r]\n/.test(cmd), "o .cmd precisa de CRLF em todas as linhas");
  assert.match(cmd, /cd \/d "%~dp0\.\."/);
  assert.match(cmd, /^runtime\\node\.exe tools\\portable-bench\.mjs --sample-minutes \d+ %\*\r$/m);
  assert.match(cmd, /^pause\r$/m);
});

test("portable-bench.mjs: sintaxe válida e só módulos do próprio node (roda sem node_modules)", () => {
  const file = path.join(ROOT, "packaging", "bench", "portable-bench.mjs");
  execFileSync(process.execPath, ["--check", file]);
  const imports = [...fs.readFileSync(file, "utf8").matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const mod of imports) assert.match(mod, /^node:/, `import fora do node: ${mod}`);
});

test("build-portable.ps1 copia packaging\\bench para tools\\ e o LEIA-ME aponta para ele", () => {
  const ps1 = read("packaging/build-portable.ps1");
  assert.match(ps1, /Copy-Tree \(Join-Path \$PSScriptRoot 'bench'\) \(Join-Path \$OutRoot 'tools'\)/);
  const leiaMe = read("packaging/portable/LEIA-ME.txt");
  assert.ok(leiaMe.includes("tools\\Medir-desempenho.cmd"));
  assert.ok(leiaMe.includes("data\\logs\\bench-*.json"));
});
