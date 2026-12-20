import fs from 'node:fs';
import path from 'node:path';
import { currentHead, detectChanges, workspaceHashOf } from './changes.js';
import { loadConfig } from './config.js';
import { PstateError } from './errors.js';
import { buildIgnoreContext, scanAllFiles } from './files.js';
import { readManifest, readSummary, readTextIfExists, summaryAbsPath, writeManifest, writeTextFile } from './manifest.js';
import { buildModuleMaterial, loadModuleInputs } from './materials.js';
import { statePaths, summaryFileForModule, type StatePaths } from './paths.js';
import { placeholderFields, renderSummary, validateSummarySymbols } from './summary.js';
import { syncProject, reassembleDocs } from './sync.js';
import type { LlmClient } from './llm.js';
import type { Manifest, ModuleRecord, PstateConfig } from './types.js';

export interface SummarizeOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  config?: PstateConfig;
  noAi?: boolean;
  llm?: LlmClient | null;
  now?: () => Date;
  /** Core-level task edits (CLI asks the user / reads flags before calling). */
  clearNext?: boolean;
  clearCurrent?: boolean;
  newCurrent?: string | null;
  newNext?: string | null;
}

export interface SummarizeResult {
  historyRelPath: string;
  historyDir: string;
  checkpoint: string;
  llmCalls: number;
  tokensUsed: number;
  warnings: string[];
  cleared: string[];
  staleModules: string[];
  baselineCommit: string | null;
  baselineCapturedAt: string;
  previousBaselineCommit: string | null;
  nextCommand: string;
}

function cleanTaskValue(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Archive PROJECT.md, STATE.md, manifest.json + meta.json; never deletes anything. */
function archiveSnapshot(
  paths: StatePaths,
  manifest: Manifest,
  now: Date,
): { dirAbs: string; dirRel: string; checkpoint: string } {
  const stamp = now.toISOString().replace(/[-:.]/g, '');
  const shortCommit = manifest.baseline.commit ? manifest.baseline.commit.slice(0, 7) : 'nogit';
  const base = `${stamp}-${shortCommit}`;
  let checkpoint = base;
  let dirAbs = path.join(paths.historyDir, checkpoint);
  let counter = 2;
  while (fs.existsSync(dirAbs)) {
    checkpoint = `${base}-${counter}`;
    dirAbs = path.join(paths.historyDir, checkpoint);
    counter += 1;
  }
  fs.mkdirSync(dirAbs, { recursive: true });
  for (const name of ['PROJECT.md', 'STATE.md', 'manifest.json'] as const) {
    const src = path.join(paths.stateDir, name);
    try {
      fs.copyFileSync(src, path.join(dirAbs, name));
    } catch {
      fs.writeFileSync(path.join(dirAbs, name), '', 'utf8');
    }
  }
  fs.writeFileSync(
    path.join(dirAbs, 'meta.json'),
    `${JSON.stringify(
      {
        historyVersion: 1,
        checkpoint,
        archivedAt: now.toISOString(),
        baseline: manifest.baseline,
        task: manifest.task,
        stats: manifest.stats,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const dirRel = path.relative(paths.root, dirAbs).replace(/\\/g, '/');
  return { dirAbs, dirRel, checkpoint };
}

function removeSummary(paths: StatePaths, summaryFile: string): void {
  try {
    fs.unlinkSync(summaryAbsPath(paths, summaryFile));
  } catch {
    // Missing cache file is fine.
  }
}

/** Mechanical no-AI baseline reset: absorb current files, keep old summaries but mark affected modules stale. */
function mechanicalReset(
  paths: StatePaths,
  config: PstateConfig,
  manifest: Manifest,
  nowIso: string,
): { manifest: Manifest; staleModules: string[] } {
  const root = paths.root;
  const ctx = buildIgnoreContext(root, config);
  const changes = detectChanges({ root, config, manifest });
  const next: Manifest = JSON.parse(JSON.stringify(manifest)) as Manifest;
  for (const [relPath, record] of Object.entries(changes.fileUpdates)) {
    if (record === null) delete next.files[relPath];
    else next.files[relPath] = record;
  }
  const affectedStale = new Set<string>();
  const staleModules = new Set<string>();

  const dirty = [...new Set(changes.dirtyModules)].sort();
  const removed: string[] = [];
  for (const moduleKey of dirty) {
    const relPaths = Object.keys(next.files).filter((relPath) => next.files[relPath]!.module === moduleKey);
    if (!relPaths.length) {
      removed.push(moduleKey);
      continue;
    }
    const material = buildModuleMaterial(root, config, moduleKey, loadModuleInputs(root, config, moduleKey, relPaths, ctx));
    const existing = next.modules[moduleKey];
    if (!existing) {
      // New module discovered while no-AI: register a mechanical placeholder.
      const summaryFile = summaryFileForModule(moduleKey);
      const text = renderSummary(moduleKey, placeholderFields(material.symbols, material.fileCount));
      writeTextFile(summaryAbsPath(paths, summaryFile), text);
      next.modules[moduleKey] = {
        summaryFile,
        inputHash: material.inputHash,
        symbols: material.symbols,
        source: 'placeholder',
        stale: false,
        explored: false,
        updatedAt: nowIso,
      };
      continue;
    }
    if (existing.source === 'placeholder') {
      // Keep placeholders mechanical and current; no LLM involved.
      const text = renderSummary(moduleKey, placeholderFields(material.symbols, material.fileCount));
      writeTextFile(summaryAbsPath(paths, existing.summaryFile), text);
      existing.symbols = material.symbols;
      existing.inputHash = material.inputHash;
      existing.stale = false;
      existing.updatedAt = nowIso;
      continue;
    }
    const summaryText = readSummary(paths, existing.summaryFile);
    const mismatch = existing.inputHash !== material.inputHash;
    existing.symbols = material.symbols;
    if (mismatch || summaryText === null || validateSummarySymbols(summaryText, material.symbols).stale) {
      existing.stale = true;
      affectedStale.add(moduleKey);
      staleModules.add(moduleKey);
    }
    // Keep the old inputHash on purpose: the cached summary does not describe the new input.
  }

  for (const moduleKey of removed) {
    const record = next.modules[moduleKey];
    if (record) removeSummary(paths, record.summaryFile);
    delete next.modules[moduleKey];
  }

  // Refresh stale flags for untouched modules (symbols comparison only).
  for (const moduleKey of Object.keys(next.modules).sort()) {
    const record = next.modules[moduleKey]!;
    const summaryText = readSummary(paths, record.summaryFile);
    let stale = summaryText === null || validateSummarySymbols(summaryText, record.symbols).stale;
    if (affectedStale.has(moduleKey)) stale = true;
    record.stale = stale;
    if (stale) staleModules.add(moduleKey);
  }

  const allFiles = scanAllFiles(root, config, ctx);
  next.baseline = {
    commit: currentHead(root),
    workspaceHash: workspaceHashOf(allFiles),
    capturedAt: nowIso,
  };
  return { manifest: next, staleModules: [...staleModules].sort() };
}

export function applyTaskEdits(manifest: Manifest, options: SummarizeOptions): string[] {
  const cleared: string[] = [];
  if (options.clearCurrent && manifest.task.current) {
    manifest.task.current = null;
    cleared.push('current');
  }
  if (options.clearNext && manifest.task.next) {
    manifest.task.next = null;
    cleared.push('next');
  }
  if (options.newCurrent !== undefined) manifest.task.current = cleanTaskValue(options.newCurrent);
  if (options.newNext !== undefined) manifest.task.next = cleanTaskValue(options.newNext);
  return cleared;
}

/**
 * Manual checkpoint:
 *  1. archive current PROJECT/STATE/manifest into history/ (never deleted);
 *  2. with AI: incremental update (harvest/LLM) absorbs current changes;
 *     --no-ai: mechanical baseline reset, affected summaries flagged stale;
 *  3. apply confirmed task edits (clear completed items);
 *  4. refresh stale flags, reassemble docs, reset baseline to current workspace.
 */
export async function summarizeProject(options: SummarizeOptions = {}): Promise<SummarizeResult> {
  const root = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig(root, env);
  const paths = statePaths(root, config);
  const manifest = readManifest(paths);
  const now = options.now ? options.now() : new Date();
  const nowIso = now.toISOString();
  const noAi = options.noAi === true;
  const previousBaselineCommit = manifest.baseline.commit;

  const archive = archiveSnapshot(paths, manifest, now);
  const warnings: string[] = [];
  let llmCalls = 0;
  let tokensUsed = 0;
  let workManifest: Manifest;

  if (!noAi) {
    // Incremental update before resetting baseline: harvest, cached reuse, LLM if needed.
    const sync = await syncProject({
      cwd: root,
      env,
      config,
      llm: options.llm,
      now: () => now,
      internal: true,
    });
    warnings.push(...sync.warnings);
    llmCalls += sync.llmCalls;
    tokensUsed += sync.tokensUsed;
    workManifest = readManifest(paths);
  } else {
    const reset = mechanicalReset(paths, config, manifest, nowIso);
    workManifest = reset.manifest;
  }

  // Apply confirmed task edits, then force the checkpoint baseline to the current workspace.
  const cleared = applyTaskEdits(workManifest, options);
  const allFiles = scanAllFiles(root, config, buildIgnoreContext(root, config));
  workManifest.baseline = {
    commit: currentHead(root),
    workspaceHash: workspaceHashOf(allFiles),
    capturedAt: nowIso,
  };

  // Refresh stale flags. Existing stale flags are never cleared here: only a
  // successful regeneration (inside sync) clears staleness.
  const staleModules = new Set<string>();
  for (const moduleKey of Object.keys(workManifest.modules).sort()) {
    const record: ModuleRecord = workManifest.modules[moduleKey]!;
    const text = readSummary(paths, record.summaryFile);
    let stale = text === null || validateSummarySymbols(text, record.symbols).stale;
    if (record.stale) stale = true;
    record.stale = stale;
    if (stale) staleModules.add(moduleKey);
  }

  writeManifest(paths, workManifest);
  reassembleDocs(paths, workManifest, now);

  return {
    historyRelPath: archive.dirRel,
    historyDir: archive.dirAbs,
    checkpoint: archive.checkpoint,
    llmCalls,
    tokensUsed,
    warnings,
    cleared,
    staleModules: [...staleModules].sort(),
    baselineCommit: workManifest.baseline.commit,
    baselineCapturedAt: nowIso,
    previousBaselineCommit,
    nextCommand: 'pstate sync',
  };
}

/** Read a previous checkpoint's PROJECT.md for tests/tools. */
export function readCheckpointProject(historyDirAbs: string): string {
  const text = readTextIfExists(path.join(historyDirAbs, 'PROJECT.md'));
  if (text === null) {
    throw new PstateError(`Checkpoint not readable: ${historyDirAbs}`, 'Check the path under .project-state/history/.');
  }
  return text;
}
