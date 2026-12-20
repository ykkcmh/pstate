import fs from 'node:fs';
import path from 'node:path';
import { PstateError } from './errors.js';
import type { PstateConfig } from './types.js';

export const CONFIG_FILE = '.pstaterc.json';

export const DEFAULT_CONFIG = {
  dir: '.project-state',
  moduleDepth: 2,
  ignore: ['node_modules/**', 'dist/**', '*.lock'],
  llm: {
    baseUrl: 'env:PSTATE_BASE_URL',
    apiKey: 'env:PSTATE_API_KEY',
    model: 'env:PSTATE_MODEL',
    maxInputTokens: 24000,
    includeHarvest: true,
  },
  init: { budget: 60000, hotModules: 10 },
  resume: { briefMaxLines: 300 },
} as const;

type RawConfig = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalObject(value: unknown): RawConfig {
  return isRecord(value) ? value : {};
}

function positiveNumber(value: unknown, fallback: number, name: string, integer = true): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new PstateError(
      `Invalid config value for ${name}: expected a positive number.`,
      `Fix "${name}" in ${CONFIG_FILE} or remove it to use the default (${fallback}).`,
    );
  }
  return integer ? Math.floor(value) : value;
}

function resolveEnvRef(value: unknown, env: NodeJS.ProcessEnv, fallback: string): string | null {
  const raw = value === undefined ? fallback : value;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('env:')) {
    const envName = trimmed.slice(4).trim();
    if (!envName) return null;
    const resolved = env[envName];
    return resolved && resolved.trim() ? resolved.trim() : null;
  }
  return trimmed;
}

export function normalizeStateDir(dir: string): string {
  const normalized = dir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return normalized || '.project-state';
}

/**
 * Load .pstaterc.json (all keys optional) merged over defaults.
 * "env:NAME" strings are resolved against `env`; unresolved values become null.
 */
export function loadConfig(root: string, env: NodeJS.ProcessEnv = process.env): PstateConfig {
  const configPath = path.join(root, CONFIG_FILE);
  let raw: RawConfig = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (!isRecord(parsed)) throw new Error('top-level value must be an object');
      raw = parsed;
    } catch (error) {
      throw new PstateError(
        `Cannot read ${CONFIG_FILE}: ${(error as Error).message}`,
        `Fix the JSON syntax in ${configPath}, or delete the file to use defaults.`,
      );
    }
  }

  const llmRaw = readOptionalObject(raw.llm);
  const initRaw = readOptionalObject(raw.init);
  const resumeRaw = readOptionalObject(raw.resume);

  const dir = typeof raw.dir === 'string' && raw.dir.trim() ? normalizeStateDir(raw.dir.trim()) : DEFAULT_CONFIG.dir;
  if (dir.includes('..') || path.isAbsolute(dir)) {
    throw new PstateError(
      `Invalid config value for dir: "${dir}".`,
      'Use a relative directory inside the project, e.g. ".project-state".',
    );
  }

  const ignoreRaw = raw.ignore === undefined ? [...DEFAULT_CONFIG.ignore] : raw.ignore;
  if (!Array.isArray(ignoreRaw) || ignoreRaw.some((item) => typeof item !== 'string')) {
    throw new PstateError(
      'Invalid config value for ignore: expected an array of glob strings.',
      `Fix "ignore" in ${CONFIG_FILE}, e.g. ["node_modules/**", "dist/**"].`,
    );
  }

  const includeRaw = llmRaw.includeHarvest ?? llmRaw.includeComments ?? DEFAULT_CONFIG.llm.includeHarvest;

  return {
    dir,
    moduleDepth: positiveNumber(raw.moduleDepth, DEFAULT_CONFIG.moduleDepth, 'moduleDepth'),
    ignore: ignoreRaw as string[],
    llm: {
      baseUrl: resolveEnvRef(llmRaw.baseUrl, env, DEFAULT_CONFIG.llm.baseUrl),
      apiKey: resolveEnvRef(llmRaw.apiKey, env, DEFAULT_CONFIG.llm.apiKey),
      model: resolveEnvRef(llmRaw.model, env, DEFAULT_CONFIG.llm.model),
      maxInputTokens: positiveNumber(llmRaw.maxInputTokens, DEFAULT_CONFIG.llm.maxInputTokens, 'llm.maxInputTokens'),
      includeHarvest: typeof includeRaw === 'boolean' ? includeRaw : DEFAULT_CONFIG.llm.includeHarvest,
    },
    init: {
      budget: positiveNumber(initRaw.budget, DEFAULT_CONFIG.init.budget, 'init.budget'),
      hotModules: positiveNumber(initRaw.hotModules, DEFAULT_CONFIG.init.hotModules, 'init.hotModules'),
    },
    resume: {
      briefMaxLines: positiveNumber(resumeRaw.briefMaxLines, DEFAULT_CONFIG.resume.briefMaxLines, 'resume.briefMaxLines'),
    },
  };
}

export function isLlmConfigured(config: PstateConfig): boolean {
  return Boolean(config.llm.baseUrl && config.llm.apiKey && config.llm.model);
}

export function llmMissingReason(config: PstateConfig): string {
  const missing: string[] = [];
  if (!config.llm.baseUrl) missing.push('PSTATE_BASE_URL (llm.baseUrl)');
  if (!config.llm.apiKey) missing.push('PSTATE_API_KEY (llm.apiKey)');
  if (!config.llm.model) missing.push('PSTATE_MODEL (llm.model)');
  return missing.length ? `missing ${missing.join(', ')}` : '';
}
