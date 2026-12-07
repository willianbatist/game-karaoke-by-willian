/**
 * Carrega os arquivos de configuração em config/ para uso do backend e da rota /api/config.
 */

import fs from "node:fs";
import path from "node:path";
import { runtimePaths } from "./runtimePaths.js";

// Caminhos vêm do contrato de ambiente (runtimePaths.js); sem KARAOKE_* = layout do repositório.
export const ROOT_DIR = runtimePaths.appDir;
export const CONFIG_DIR = runtimePaths.configDir;
export const FRONTEND_DIR = runtimePaths.frontendDir;
export const CACHE_DIR = runtimePaths.cacheDir;
export const DATA_DIR = runtimePaths.dataDir;

const DEFAULT_SCORING_CONFIG = {
  heuristic: {
    stability_window_frames: 5,
    stability_tolerance_semitones: 1.5,
    full_score_coverage: 0.6,
  },
};

/**
 * Lê e interpreta config/default.json.
 */
export function loadDefaultConfig() {
  const filePath = path.join(CONFIG_DIR, "default.json");
  const raw = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(raw);
}

/**
 * Lê e interpreta config/compatibility-weights.json.
 */
export function loadCompatibilityWeights() {
  const filePath = path.join(CONFIG_DIR, "compatibility-weights.json");
  const raw = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(raw);
}

/**
 * Retorna apenas os blocos públicos exigidos pelo frontend em GET /api/config (CONTRACTS.md §5).
 */
export function getPublicConfig() {
  const cfg = loadDefaultConfig();
  return {
    audio: cfg.audio ?? {},
    tolerances: cfg.tolerances ?? {},
    scoring: cfg.scoring ?? DEFAULT_SCORING_CONFIG,
  };
}