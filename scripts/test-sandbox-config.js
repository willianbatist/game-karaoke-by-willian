/**
 * Testes da T5.8 — arquivos da validação no Windows Sandbox (FASE_5 §6.8).
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildWsb } from "./make-sandbox-wsb.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test(".wsb: pasta portátil e scripts somente leitura, resultados graváveis, microfone e rede ligados", () => {
  const xml = buildWsb({
    portableDir: "C:\\DEV\\karaoke\\dist\\Karaoke",
    sandboxDir: "C:\\DEV\\karaoke\\packaging\\sandbox",
    resultsDir: "C:\\DEV\\karaoke\\dist\\sandbox-results",
  });
  const folders = [...xml.matchAll(/<HostFolder>(.*?)<\/HostFolder>\s*<SandboxFolder>(.*?)<\/SandboxFolder>\s*<ReadOnly>(.*?)<\/ReadOnly>/g)].map(
    ([, host, inside, ro]) => ({ host, inside, ro })
  );
  assert.deepEqual(folders, [
    { host: "C:\\DEV\\karaoke\\dist\\Karaoke", inside: "C:\\KaraokeSrc", ro: "true" },
    { host: "C:\\DEV\\karaoke\\packaging\\sandbox", inside: "C:\\KaraokeTest", ro: "true" },
    { host: "C:\\DEV\\karaoke\\dist\\sandbox-results", inside: "C:\\Results", ro: "false" },
  ]);
  assert.match(xml, /<AudioInput>Enable<\/AudioInput>/);
  assert.match(xml, /<Networking>Enable<\/Networking>/);
  assert.match(xml, /C:\\KaraokeTest\\sandbox-logon\.cmd/);
});

test(".wsb escapa caracteres de XML no caminho do computador", () => {
  const xml = buildWsb({ portableDir: "C:\\A&B <x>", sandboxDir: "C:\\s", resultsDir: "C:\\r" });
  assert.ok(xml.includes("C:\\A&amp;B &lt;x&gt;"));
  assert.ok(!xml.includes("A&B"));
});

test("sandbox-logon.cmd: CRLF, copia sem os logs do host, selftest, abre o launcher e roda as checagens", () => {
  const cmd = fs.readFileSync(path.join(ROOT, "packaging", "sandbox", "sandbox-logon.cmd"), "utf8");
  assert.ok(cmd.includes("\r\n"));
  const order = [
    "robocopy C:\\KaraokeSrc C:\\Karaoke",
    'start "" /wait C:\\Karaoke\\Karaoke.exe --selftest',
    'start "" C:\\Karaoke\\Karaoke.exe',
    "C:\\Karaoke\\runtime\\node.exe C:\\KaraokeTest\\sandbox-check.mjs C:\\Karaoke %R%",
  ].map((needle) => {
    const at = cmd.indexOf(needle);
    assert.ok(at >= 0, `faltando: ${needle}`);
    return at;
  });
  assert.deepEqual([...order].sort((a, b) => a - b), order, "etapas fora de ordem");
  assert.match(cmd, /\/XD C:\\KaraokeSrc\\data\\logs/);
});
