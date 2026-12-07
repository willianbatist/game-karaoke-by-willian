/**
 * Atualiza o yt-dlp e exibe a versão instalada após a atualização.
 * - Dev: `pip install --upgrade yt-dlp` no ambiente virtual do worker (worker/.venv).
 * - Portátil (KARAOKE_MODE=portable): `yt-dlp.exe -U` no executável de KARAOKE_YTDLP
 *   (bin\ é gravável; FASE_5 §9).
 */

import { spawnSync } from "node:child_process";
import { runtimePaths } from "../backend/utils/runtimePaths.js";
import { getVenvPaths, ROOT_DIR } from "./lib/venvPaths.js";

function updatePortable() {
  const { bin } = runtimePaths.ytdlp;
  console.log(`==> Atualizando ${bin} (yt-dlp -U)...`);
  const res = spawnSync(bin, ["-U"], { stdio: "inherit" });
  if (res.status !== 0) {
    console.error("\n❌ Falha ao atualizar o yt-dlp (sem internet ou pasta sem permissão de escrita?).");
    process.exit(res.status ?? 1);
  }
  const ver = spawnSync(bin, ["--version"], { encoding: "utf-8", timeout: 10000 });
  console.log(`\n✅ yt-dlp pronto. Versão atual: ${(ver.stdout || "").trim() || "desconhecida"}`);
}

function main() {
  console.log("=== Atualização do yt-dlp (game-karaoke-by-willian) ===");

  if (runtimePaths.mode === "portable") {
    updatePortable();
    return;
  }

  const venvPaths = getVenvPaths();

  if (!venvPaths.hasVenv) {
    console.error(
      `❌ Ambiente virtual não encontrado em ${venvPaths.venvDir}.\n` +
        "   Rode primeiro: python3 worker/setup/install.py"
    );
    process.exit(1);
  }

  console.log("==> Atualizando pacote yt-dlp no worker/.venv...");
  const updateRes = spawnSync(
    venvPaths.pythonBin,
    ["-m", "pip", "install", "--upgrade", "yt-dlp"],
    {
      cwd: ROOT_DIR,
      stdio: "inherit",
    }
  );

  if (updateRes.status !== 0) {
    console.error("\n❌ Falha ao atualizar o yt-dlp via pip.");
    process.exit(updateRes.status ?? 1);
  }

  // Confirma a versão instalada
  const refreshedPaths = getVenvPaths();
  const verRes = spawnSync(refreshedPaths.ytdlpBin, ["--version"], {
    encoding: "utf-8",
    timeout: 10000,
  });

  if (verRes.status === 0 && verRes.stdout) {
    console.log(`\n✅ yt-dlp atualizado com sucesso! Versão atual: ${verRes.stdout.trim()}`);
  } else {
    console.log("\n✅ Comando de atualização concluído.");
  }
}

main();