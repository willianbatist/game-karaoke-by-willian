/**
 * Gera dist/karaoke-test.wsb (Windows Sandbox) para a validação em "computador formatado" — T5.8.
 *
 *   npm run sandbox:wsb      → depois, dois cliques em dist\karaoke-test.wsb
 *
 * O .wsb exige caminhos absolutos do computador, por isso é gerado (e fica em dist/, fora do Git):
 *   dist\Karaoke          → C:\KaraokeSrc (somente leitura; o logon copia para C:\Karaoke)
 *   packaging\sandbox     → C:\KaraokeTest (somente leitura; scripts da validação)
 *   dist\sandbox-results  → C:\Results (gravável; relatórios e logs voltam para cá)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildWsb({ portableDir, sandboxDir, resultsDir }) {
  const folder = (host, inside, readOnly) => `    <MappedFolder>
      <HostFolder>${xmlEscape(host)}</HostFolder>
      <SandboxFolder>${inside}</SandboxFolder>
      <ReadOnly>${readOnly}</ReadOnly>
    </MappedFolder>`;
  return `<Configuration>
  <MappedFolders>
${folder(portableDir, "C:\\KaraokeSrc", true)}
${folder(sandboxDir, "C:\\KaraokeTest", true)}
${folder(resultsDir, "C:\\Results", false)}
  </MappedFolders>
  <AudioInput>Enable</AudioInput>
  <Networking>Enable</Networking>
  <LogonCommand>
    <Command>cmd.exe /c start "Validacao do Karaoke" cmd.exe /k C:\\KaraokeTest\\sandbox-logon.cmd</Command>
  </LogonCommand>
</Configuration>
`;
}

function main() {
  const portableDir = path.join(ROOT, "dist", "Karaoke");
  const sandboxDir = path.join(ROOT, "packaging", "sandbox");
  const resultsDir = path.join(ROOT, "dist", "sandbox-results");
  if (!fs.existsSync(path.join(portableDir, "Karaoke.exe"))) {
    console.error(`Pasta portátil não encontrada em ${portableDir}. Rode antes: build-portable.cmd`);
    process.exit(1);
  }
  fs.rmSync(resultsDir, { recursive: true, force: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  const out = path.join(ROOT, "dist", "karaoke-test.wsb");
  fs.writeFileSync(out, buildWsb({ portableDir, sandboxDir, resultsDir }), "utf8");
  console.log(`Gerado: ${out}\nResultados aparecerão em: ${resultsDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
