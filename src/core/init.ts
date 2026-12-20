import fs from 'node:fs';
import path from 'node:path';
import {
  assembleProject,
  assembleState,
  DEFAULT_GOAL,
  detectProjectName,
  extractDoneFromState,
  extractGoalFromProject,
} from './assemble.js';
import {
  computeSavedPercent,
  formatBill,
  formatCompactTokens,
  savedTokensThisRun,
  type SyncBill,
} from './bill.js';
import { currentHead, fullRereadTokens, workspaceHashOf } from './changes.js';
import { isLlmConfigured, loadConfig } from './config.js';
import { PstateError } from './errors.js';
import { buildIgnoreContext, scanAllFiles } from './files.js';
import { gitChurn, isGitRepo } from './git.js';
import { estimateSingleModuleCallTokens, type LlmClient } from './llm.js';
import {
  emptyManifest,
  readTextIfExists,
  writeManifest,
  writeTextFile,
} from './manifest.js';
import { buildModuleMaterial, inputsFromScanned } from './materials.js';
import { moduleKeyForFile, statePaths, summaryFileForModule, type StatePaths } from './paths.js';
import { placeholderFields, renderSummary } from './summary.js';
import {
  createLlmClient,
  generateSummaries,
  moduleRecordForSummary,
  writeGeneratedSummaries,
} from './summaryPipeline.js';
import type {
  FileRecord,
  Manifest,
  ModuleMaterial,
  ModuleRecord,
  PstateConfig,
  ScannedFile,
} from './types.js';

export interface InitOptions {
  cwd?: string;
  goal?: string;
  current?: string;
  done?: string;
  budget?: number;
  maxModules?: number;
  noLlm?: boolean;
  force?: boolean;
  env?: NodeJS.ProcessEnv;
  config?: PstateConfig;
  llm?: LlmClient | null;
  now?: () => Date;
}

export interface InitResult {
  filesScanned: number;
  modulesTotal: number;
  selectedModules: string[];
  entryModules: string[];
  placeholderModules: string[];
  llmCalls: number;
  tokensUsed: number;
  budget: number;
  budgetUsedEstimate: number;
  fullRereadTokens: number;
  bill: SyncBill;
  billText: string;
  warnings: string[];
  gitignoreAdded: string[];
  stateDir: string;
  nextCommand: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 5) return;
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

function resolveEntryPathToModule(
  rawPath: string,
  config: PstateConfig,
  fileModules: Map<string, string>,
  sourceFiles: ScannedFile[],
): string | null {
  const clean = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!clean) return null;
  const direct = fileModules.get(clean);
  if (direct) return direct;
  const stem = clean.replace(/\.[^./]+$/, '');
  const stripped = stem.replace(/^(dist|build|lib|out)\//, '');
  for (const file of sourceFiles) {
    const fileStem = file.relPath.replace(/\.[^./]+$/, '');
    if (fileStem === stripped || fileStem.replace(/^src\//, '') === stripped || fileStem.endsWith(`/${stripped}`)) {
      return moduleKeyForFile(file.relPath, config.moduleDepth);
    }
  }
  return null;
}

export function detectEntryModules(
  root: string,
  config: PstateConfig,
  materials: ModuleMaterial[],
  allFiles: ScannedFile[],
): string[] {
  const fileModules = new Map<string, string>();
  for (const file of allFiles) fileModules.set(file.relPath, moduleKeyForFile(file.relPath, config.moduleDepth));
  const knownModules = new Set(materials.map((m) => m.module));
  const entry = new Set<string>();

  // package.json entry fields
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (isRecord(pkg)) {
        const declared: string[] = [];
        for (const key of ['main', 'module', 'bin', 'exports']) collectStrings(pkg[key], declared);
        for (const raw of declared) {
          if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i.test(raw)) continue;
          const moduleKey = resolveEntryPathToModule(raw, config, fileModules, allFiles);
          if (moduleKey && knownModules.has(moduleKey)) entry.add(moduleKey);
        }
      }
    } catch {
      // Invalid package.json: fall back to name/route heuristics.
    }
  }

  // Conventional entry file names
  for (const file of allFiles) {
    if (/(^|\/)(index|main|app|server|cli|routes?|router|api|__main__|manage)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i.test(file.relPath)) {
      const moduleKey = moduleKeyForFile(file.relPath, config.moduleDepth);
      if (knownModules.has(moduleKey)) entry.add(moduleKey);
    }
  }

  // Route registrations found in skeletons
  for (const material of materials) {
    if (material.skeleton.split('\n').some((line) => line.startsWith('route '))) entry.add(material.module);
  }

  return [...entry].sort();
}

function appendGitignore(root: string, dir: string): string[] {
  const gitignorePath = path.join(root, '.gitignore');
  let existing = '';
  try {
    existing = fs.readFileSync(gitignorePath, 'utf8');
  } catch {
    existing = '';
  }
  const lines = existing.split(/\r?\n/);
  const normalized = new Set(
    lines
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.replace(/^\/+/, '').replace(/\/+$/, '')),
  );
  const wanted = [`${dir}/modules/`, `${dir}/history/`];
  const added: string[] = [];
  for (const entry of wanted) {
    const norm = entry.replace(/\/+$/, '');
    if (!normalized.has(norm)) {
      added.push(entry);
      normalized.add(norm);
    }
  }
  if (!added.length) return [];
  let out = existing;
  if (out && !out.endsWith('\n')) out += '\n';
  if (out && !out.endsWith('\n\n')) out += '\n';
  out += added.join('\n') + '\n';
  fs.writeFileSync(gitignorePath, out, 'utf8');
  return added;
}

function defaultGoalFromReadme(root: string): string {
  for (const name of ['README.md', 'readme.md', 'README']) {
    try {
      const content = fs.readFileSync(path.join(root, name), 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!') || trimmed.startsWith('<')) continue;
        return trimmed.length > 200 ? `${trimmed.slice(0, 199)}…` : trimmed;
      }
    } catch {
      // try next README variant
    }
  }
  return '';
}

export async function initProject(options: InitOptions = {}): Promise<InitResult> {
  const root = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig(root, env);
  const paths = statePaths(root, config);
  const now = options.now ? options.now() : new Date();

  if (fs.existsSync(paths.manifest) && !options.force) {
    throw new PstateError(
      `pstate is already initialized at ${paths.stateDir}.`,
      'Run `pstate sync` to update it, or `pstate init --force` to rebuild (history/ is preserved).',
    );
  }

  const previousProject = readTextIfExists(paths.project);
  const previousState = readTextIfExists(paths.state);
  const existingGoal = extractGoalFromProject(previousProject);
  const existingDone = extractDoneFromState(previousState);

  const ctx = buildIgnoreContext(root, config);
  const allFiles = scanAllFiles(root, config, ctx);
  const full = fullRereadTokens(allFiles);
  const workspaceHash = workspaceHashOf(allFiles);

  // Build manifest file records and module materials (zero LLM tokens).
  const files: Record<string, FileRecord> = {};
  const filesByModule = new Map<string, ScannedFile[]>();
  for (const file of allFiles) {
    const moduleKey = moduleKeyForFile(file.relPath, config.moduleDepth);
    filesByModule.set(moduleKey, [...(filesByModule.get(moduleKey) ?? []), file]);
  }
  const inputsByModule = new Map<string, ReturnType<typeof inputsFromScanned>>();
  for (const [moduleKey, moduleFiles] of filesByModule) {
    const inputs = inputsFromScanned(moduleFiles);
    inputsByModule.set(moduleKey, inputs);
    for (const input of inputs) {
      const file = moduleFiles.find((f) => f.relPath === input.relPath)!;
      files[input.relPath] = {
        size: file.size,
        mtime: file.mtime,
        contentHash: file.contentHash,
        ifaceHash: input.ifaceHash,
        module: moduleKey,
      };
    }
  }

  const moduleKeys = [...filesByModule.keys()].sort();
  const materials = new Map<string, ModuleMaterial>();
  for (const moduleKey of moduleKeys) {
    materials.set(moduleKey, buildModuleMaterial(root, config, moduleKey, inputsByModule.get(moduleKey) ?? []));
  }

  // Deterministic sampling: entry points + git churn hotspots.
  const entryModules = detectEntryModules(root, config, [...materials.values()], allFiles);
  const churnFiles = isGitRepo(root) ? gitChurn(root) : {};
  const churnByModule = new Map<string, number>();
  for (const [relPath, count] of Object.entries(churnFiles)) {
    const moduleKey = moduleKeyForFile(relPath, config.moduleDepth);
    if (materials.has(moduleKey)) churnByModule.set(moduleKey, (churnByModule.get(moduleKey) ?? 0) + count);
  }
  const byChurn = (a: string, b: string): number =>
    (churnByModule.get(b) ?? 0) - (churnByModule.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0);
  const entrySorted = [...entryModules].sort(byChurn);
  const churnSorted = [...churnByModule.entries()]
    .filter(([moduleKey, count]) => count > 0 && !entryModules.includes(moduleKey))
    .map(([moduleKey]) => moduleKey)
    .sort(byChurn);
  const hasSignal = entrySorted.length > 0 || churnSorted.length > 0;
  const fallbackSorted = [...moduleKeys].sort((a, b) => {
    const ma = materials.get(a)!;
    const mb = materials.get(b)!;
    return mb.fileCount - ma.fileCount || mb.symbols.length - ma.symbols.length || (a < b ? -1 : 1);
  });
  const orderedCandidates = hasSignal ? [...entrySorted, ...churnSorted] : fallbackSorted;

  const hotLimit = Math.max(1, options.maxModules ?? config.init.hotModules);
  const budget = Math.max(1, options.budget ?? config.init.budget);
  const llmAvailable = !options.noLlm && (options.llm !== undefined ? options.llm !== null : isLlmConfigured(config));

  const selected: ModuleMaterial[] = [];
  let budgetUsedEstimate = 0;
  for (const moduleKey of orderedCandidates) {
    if (selected.length >= hotLimit) break;
    const material = materials.get(moduleKey)!;
    if (!llmAvailable || material.harvest.sufficient) {
      selected.push(material);
      continue;
    }
    const cost = estimateSingleModuleCallTokens(material, config.llm.includeHarvest);
    if (budgetUsedEstimate + cost <= budget) {
      selected.push(material);
      budgetUsedEstimate += cost;
    }
  }
  const selectedKeys = selected.map((m) => m.module).sort();
  const placeholderKeys = moduleKeys.filter((key) => !selectedKeys.includes(key));

  let llm: LlmClient | null;
  if (options.noLlm) llm = null;
  else if (options.llm !== undefined) llm = options.llm;
  else llm = createLlmClient(config);

  const generated = await generateSummaries({
    paths,
    config,
    materials: selected,
    existingModules: undefined,
    llm,
    now,
  });

  const warnings = [...generated.warnings];
  if (selectedKeys.length === 0 && moduleKeys.length > 0) {
    warnings.push(
      `init 预算（${budget} tokens）不足以采样任何需要 LLM 的模块；所有模块均为占位。可调大 --budget 或减少无关文件后重试 \`pstate init --force\`。`,
    );
  }

  // Write summaries: selected via pipeline, others as one-line placeholders.
  writeGeneratedSummaries(paths, generated);
  const modules: Record<string, ModuleRecord> = {};
  for (const moduleKey of moduleKeys) {
    const material = materials.get(moduleKey)!;
    const generatedItem = generated.generated[moduleKey];
    if (selectedKeys.includes(moduleKey) && generatedItem) {
      modules[moduleKey] = moduleRecordForSummary(generatedItem);
      continue;
    }
    const fields = placeholderFields(material.symbols, material.fileCount);
    const summaryFile = summaryFileForModule(moduleKey);
    const text = renderSummary(moduleKey, fields);
    writeTextFile(path.join(paths.stateDir, ...summaryFile.split('/')), text);
    modules[moduleKey] = {
      summaryFile,
      inputHash: material.inputHash,
      symbols: material.symbols,
      source: 'placeholder',
      stale: false,
      explored: false,
      updatedAt: now.toISOString(),
    };
  }

  const commit = currentHead(root);
  const manifest: Manifest = emptyManifest(now.toISOString());
  manifest.baseline = { commit, workspaceHash, capturedAt: now.toISOString() };
  manifest.files = files;
  manifest.modules = modules;
  manifest.task = {
    current: options.current?.trim() ? options.current.trim() : null,
    next: null,
  };
  manifest.stats.llmCalls = generated.llmCalls;
  manifest.stats.tokensUsed = generated.tokensUsed;
  manifest.stats.tokensSavedEstimate = savedTokensThisRun(Math.ceil(full.chars / 4), generated.tokensUsed);

  // Goal / done criteria: explicit flag > preserved previous state > README/default.
  const goal = options.goal?.trim()
    ? options.goal.trim()
    : existingGoal ?? (options.force ? '' : defaultGoalFromReadme(root));
  const done = options.done?.trim() ? options.done.trim() : existingDone;
  const projectName = detectProjectName(root);
  const summaries: Record<string, string> = {};
  for (const moduleKey of moduleKeys) {
    const file = path.join(paths.stateDir, ...modules[moduleKey]!.summaryFile.split('/'));
    try {
      summaries[moduleKey] = fs.readFileSync(file, 'utf8');
    } catch {
      // Missing summary will be shown as missing in PROJECT.md; sync self-heals it.
    }
  }
  const projectText = assembleProject({ projectName, goal, manifest, summaries });
  const stateText = assembleState({ manifest, doneCriteria: done, now });
  writeManifest(paths, manifest);
  writeTextFile(paths.project, projectText);
  writeTextFile(paths.state, stateText);

  const gitignoreAdded = appendGitignore(root, config.dir);

  const bill: SyncBill = {
    filesChanged: allFiles.length,
    modulesUpdated: selectedKeys.length,
    llmCalls: generated.llmCalls,
    tokensUsed: generated.tokensUsed,
    fullRereadTokens: Math.ceil(full.chars / 4),
    savedPercent: computeSavedPercent(Math.ceil(full.chars / 4), generated.tokensUsed),
  };

  return {
    filesScanned: allFiles.length,
    modulesTotal: moduleKeys.length,
    selectedModules: selectedKeys,
    entryModules,
    placeholderModules: placeholderKeys,
    llmCalls: generated.llmCalls,
    tokensUsed: generated.tokensUsed,
    budget,
    budgetUsedEstimate,
    fullRereadTokens: bill.fullRereadTokens,
    bill,
    billText: formatBill(bill),
    warnings,
    gitignoreAdded,
    stateDir: config.dir,
    nextCommand: 'pstate resume',
  };
}

export function formatInitSummary(result: InitResult): string {
  const lines = [
    `pstate init: ${result.filesScanned} files, ${result.modulesTotal} modules, ${result.selectedModules.length} sampled (${result.placeholderModules.length} placeholders).`,
    `LLM: ${result.llmCalls} ${result.llmCalls === 1 ? 'call' : 'calls'}, ~${formatCompactTokens(result.tokensUsed)} tokens (init budget ≤ ${formatCompactTokens(result.budget)} input tokens; planned ≤ ${formatCompactTokens(result.budgetUsedEstimate)}). Full re-read estimate: ~${formatCompactTokens(result.fullRereadTokens)} tokens. Saved ≈ ${result.bill.savedPercent.toFixed(1)}%.`,
  ];
  if (result.entryModules.length) lines.push(`Entry-point modules: ${result.entryModules.join(', ')}`);
  if (result.gitignoreAdded.length) lines.push(`Updated .gitignore: ${result.gitignoreAdded.join(' ')}`);
  for (const warning of result.warnings) lines.push(`Warning: ${warning}`);
  lines.push(`State written to ${result.stateDir}/; next: pstate resume`);
  return lines.join('\n');
}
