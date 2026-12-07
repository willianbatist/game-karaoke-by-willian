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

export const OVERRIDE_FILE_NAME = "config.override.json";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Merge profundo: objetos são mesclados recursivamente; arrays e valores escalares do override substituem.
 */
export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(value) && isPlainObject(base[key]) ? deepMerge(base[key], value) : value;
  }
  return result;
}

/**
 * Lê <dataDir>/config.override.json. Ausente → null. Inválido → aviso e null
 * (um override quebrado no pendrive não pode impedir o app de abrir).
 */
function readOverride(dataDir) {
  const filePath = path.join(dataDir, OVERRIDE_FILE_NAME);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8").replace(/^﻿/, ""));
    if (isPlainObject(parsed)) return parsed;
    console.warn(`[config] ${filePath} ignorado: o conteúdo deve ser um objeto JSON.`);
  } catch (err) {
    console.warn(`[config] ${filePath} ignorado: JSON inválido (${err.message}).`);
  }
  return null;
}

/**
 * Lê config/default.json e aplica por cima <dataDir>/config.override.json, se existir
 * (FASE_5_BUILD_PORTATIL_WINDOWS.md §6.6). Os diretórios são injetáveis nos testes.
 */
export function loadDefaultConfig({ configDir = CONFIG_DIR, dataDir = DATA_DIR } = {}) {
  const filePath = path.join(configDir, "default.json");
  const base = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  const override = readOverride(dataDir);
  return override ? deepMerge(base, override) : base;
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