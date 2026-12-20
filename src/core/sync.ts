import fs from 'node:fs';
import path from 'node:path';
import {
  assembleProject,
  assembleState,
  detectProjectName,
  extractDoneFromState,
  extractGoalFromProject,
} from './assemble.js';
import {
  computeSavedPercent,
  formatBill,
  savedTokensThisRun,
  type SyncBill,
} from './bill.js';
import { detectChanges, fullRereadTokens, workspaceHashOf } from './changes.js';
import { loadConfig } from './config.js';
import { PstateError } from './errors.js';
import { buildIgnoreContext, scanAllFiles } from './files.js';
import { currentHead } from './changes.js';
import { readManifest, readSummary, readTextIfExists, summaryAbsPath, writeManifest, writeTextFile } from './manifest.js';
import { buildModuleMaterial, loadModuleInputs } from './materials.js';
import { statePaths, type StatePaths } from './paths.js';
import { validateSummarySymbols } from './summary.js';
import {
  createLlmClient,
  generateSummaries,
  moduleRecordForSummary,
  writeGeneratedSummaries,
  type GeneratedSummary,
} from './summaryPipeline.js';
import type {
  ChangeSet,
  DirtyReason,
  Manifest,
  ModuleMaterial,
  ModuleRecord,
  PstateConfig,
  ScannedFile,
} from './types.js';
import type { LlmClient as Llm } from './llm.js';

export interface SyncOptions {
  cwd?: string;
  noLlm?: boolean;
  dryRun?: boolean;
  /** Explicit client (tests). `null` forces no LLM; `undefined` uses config/env. */
  llm?: Llm | null;
  env?: NodeJS.ProcessEnv;
  config?: PstateConfig;
  now?: () => Date;
  /** Internal use by summarize: do not increment stats.syncs. */
  internal?: boolean;
}

export interface SyncResult {
  dryRun: boolean;
  filesChanged: number;
  modulesUpdated: number;
  changedPaths: string[];
  dirtyModules: string[];
  dirtyReasons: Record<string, DirtyReason[]>;
  nonsemantic: Array<{ relPath: string; module: string; kind: string; reason: string }>;
  removedModules: string[];
  bill: SyncBill;
  billText: string;
  llmCalls: number;
  tokensUsed: number;
  warnings: string[];
  projectUpdated: boolean;
  stateUpdated: boolean;
  manifestUpdated: boolean;
  nextCommand: string;
}

function emptyBill(): SyncBill {
  return { filesChanged: 0, modulesUpdated: 0, llmCalls: 0, tokensUsed: 0, fullRereadTokens: 0, savedPercent: 100 };
}

function loadAllSummaries(paths: StatePaths, manifest: Manifest): Record<string, string> {
  const summaries: Record<string, string> = {};
  for (const key of Object.keys(manifest.modules).sort()) {
    const text = readSummary(paths, manifest.modules[key]!.summaryFile);
    if (text !== null) summaries[key] = text;
  }
  return summaries;
}

/**
 * Recompute stale flags for every module from current summaries + manifest symbols.
 * Regenerated modules get a fresh verdict; other modules only ever gain staleness,
 * so e.g. a mechanical summarize (old summary + new inputHash) cannot be silently
 * cleared by a no-change sync.
 */
function refreshStaleFlags(paths: StatePaths, manifest: Manifest, regenerated: Set<string>): boolean {
  let changed = false;
  for (const key of Object.keys(manifest.modules).sort()) {
    const record = manifest.modules[key]!;
    const text = readSummary(paths, record.summaryFile);
    const computed = text === null || validateSummarySymbols(text, record.symbols).stale;
    const stale = regenerated.has(key) ? computed : record.stale || computed;
    if (record.stale !== stale) {
      record.stale = stale;
      changed = true;
    }
  }
  return changed;
}

/** Reassemble PROJECT.md and STATE.md from manifest + cached summaries. */
export function reassembleDocs(
  paths: StatePaths,
  manifest: Manifest,
  now: Date,
  options: { goal?: string; doneCriteria?: string; projectName?: string } = {},
): { project: string; state: string; projectText: string; stateText: string } {
  const existingProject = readTextIfExists(paths.project);
  const existingState = readTextIfExists(paths.state);
  const goal = options.goal ?? extractGoalFromProject(existingProject) ?? '';
  const doneCriteria = options.doneCriteria ?? extractDoneFromState(existingState);
  const projectName = options.projectName ?? detectProjectName(paths.root);
  const summaries = loadAllSummaries(paths, manifest);
  const projectText = assembleProject({ projectName, goal, manifest, summaries });
  const stateText = assembleState({ manifest, doneCriteria, now });
  writeTextFile(paths.project, projectText);
  writeTextFile(paths.state, stateText);
  return { project: paths.project, state: paths.state, projectText, stateText };
}

function removeSummaryFor(paths: StatePaths, record: ModuleRecord): void {
  try {
    fs.unlinkSync(summaryAbsPath(paths, record.summaryFile));
  } catch {
    // Already missing: nothing to clean up.
  }
}

export function describeDryRun(result: SyncResult): string {
  if (result.dryRun) {
    const lines: string[] = [];
    if (result.modulesUpdated === 0) {
      lines.push(`pstate sync --dry-run: ${result.filesChanged} files changed, 0 modules would be rebuilt.`);
      if (result.nonsemantic.length) {
        for (const item of result.nonsemantic) {
          lines.push(`- 非语义变更 ${item.relPath}（${describeReason(item.reason)}）→ 仅更新 contentHash`);
        }
      }
      lines.push('Next: pstate resume');
      return lines.join('\n');
    }
    lines.push(`pstate sync --dry-run: ${result.filesChanged} files changed, ${result.modulesUpdated} modules would be rebuilt.`);
    for (const moduleKey of result.dirtyModules) {
      const reasons = result.dirtyReasons[moduleKey] ?? [];
      const detail = reasons
        .map((reason) => `${reason.file}（${describeReason(reason.kind)}）`)
        .join('；');
      lines.push(`- ${moduleKey}: ${detail}`);
    }
    for (const item of result.nonsemantic) {
      lines.push(`- 非语义变更 ${item.relPath}（${describeReason(item.reason)}）→ 仅更新 contentHash`);
    }
    if (result.removedModules.length) {
      lines.push(`- 将移除模块摘要: ${result.removedModules.join(', ')}`);
    }
    if (result.modulesUpdated === 0) lines.push('没有需要重建的模块。');
    lines.push('Next: pstate sync');
    return lines.join('\n');
  }
  return result.billText;
}

export function describeReason(kind: string): string {
  switch (kind) {
    case 'new-module':
      return '新模块';
    case 'new-file':
      return '新增文件';
    case 'deleted-file':
      return '删除文件';
    case 'interface-changed':
      return '导出接口/签名变化';
    case 'plain-changed':
      return '纯文本内容变化';
    case 'summary-missing':
      return '摘要缓存缺失';
    case 'interface-unchanged':
      return '仅非语义改动（注释/格式/实现体）';
    case 'sensitive-file':
      return '敏感文件仅更新哈希';
    case 'ignored-now':
      return '已命中忽略规则';
    case 'content-identical':
      return '内容未变';
    default:
      return kind;
  }
}

export async function syncProject(options: SyncOptions = {}): Promise<SyncResult> {
  const root = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig(root, env);
  const paths = statePaths(root, config);
  const manifest = readManifest(paths);
  const now = options.now ? options.now() : new Date();
  const ctx = buildIgnoreContext(root, config);
  const changes: ChangeSet = detectChanges({ root, config, manifest });

  // Self-heal: a module whose cached summary file disappeared is treated as dirty.
  for (const moduleKey of Object.keys(manifest.modules).sort()) {
    const record = manifest.modules[moduleKey]!;
    if (!changes.dirtyModules.includes(moduleKey) && readSummary(paths, record.summaryFile) === null) {
      changes.dirtyModules.push(moduleKey);
      changes.dirtyModules.sort();
      changes.dirtyReasons[moduleKey] = [{ file: record.summaryFile, kind: 'summary-missing' }];
    }
  }

  const dirtyReasons = changes.dirtyReasons;
  const removedCandidate = changes.dirtyModules.filter((moduleKey) => {
    return !Object.values(changes.fileUpdates).some((record) => record && record.module === moduleKey);
  });
  // A removed module has no files left after applying updates.
  const remainingFileModules = new Set<string>();
  for (const [relPath, record] of Object.entries(manifest.files)) {
    const updated = changes.fileUpdates[relPath];
    if (updated === undefined) remainingFileModules.add(record.module);
    else if (updated !== null) remainingFileModules.add(updated.module);
  }
  for (const [relPath, record] of Object.entries(changes.fileUpdates)) {
    if (record && !(relPath in manifest.files)) remainingFileModules.add(record.module);
  }
  const removedModules = removedCandidate.filter((moduleKey) => !remainingFileModules.has(moduleKey));

  if (options.dryRun) {
    const result: SyncResult = {
      dryRun: true,
      filesChanged: changes.changedPaths.length,
      modulesUpdated: changes.dirtyModules.length,
      changedPaths: changes.changedPaths,
      dirtyModules: changes.dirtyModules,
      dirtyReasons,
      nonsemantic: changes.nonsemantic.map((item) => ({ ...item })),
      removedModules,
      bill: emptyBill(),
      billText: '',
      llmCalls: 0,
      tokensUsed: 0,
      warnings: [],
      projectUpdated: false,
      stateUpdated: false,
      manifestUpdated: false,
      nextCommand: 'pstate sync',
    };
    result.billText = formatBill({ ...result.bill, filesChanged: result.filesChanged, modulesUpdated: result.modulesUpdated });
    return result;
  }

  const next: Manifest = JSON.parse(JSON.stringify(manifest)) as Manifest;
  for (const [relPath, record] of Object.entries(changes.fileUpdates)) {
    if (record === null) delete next.files[relPath];
    else next.files[relPath] = record;
  }

  const warnings: string[] = [];
  let llmCalls = 0;
  let tokensUsed = 0;

  // Build materials for every dirty module that still has files.
  const dirtyWithFiles = changes.dirtyModules.filter((moduleKey) => !removedModules.includes(moduleKey));
  const materials: ModuleMaterial[] = [];
  for (const moduleKey of dirtyWithFiles) {
    const relPaths = Object.keys(next.files).filter((relPath) => next.files[relPath]!.module === moduleKey);
    const inputs = loadModuleInputs(root, config, moduleKey, relPaths, ctx);
    materials.push(buildModuleMaterial(root, config, moduleKey, inputs));
  }

  for (const moduleKey of removedModules) {
    const record = next.modules[moduleKey];
    if (record) removeSummaryFor(paths, record);
    delete next.modules[moduleKey];
  }

  let llm: Llm | null;
  if (options.noLlm) llm = null;
  else if (options.llm !== undefined) llm = options.llm;
  else llm = createLlmClient(config);

  const generatedRecords: Record<string, GeneratedSummary> = {};
  if (materials.length) {
    const generated = await generateSummaries({
      paths,
      config,
      materials,
      existingModules: manifest.modules,
      llm,
      now,
    });
    llmCalls += generated.llmCalls;
    tokensUsed += generated.tokensUsed;
    warnings.push(...generated.warnings);
    writeGeneratedSummaries(paths, generated);
    for (const [moduleKey, item] of Object.entries(generated.generated)) {
      generatedRecords[moduleKey] = item;
      next.modules[moduleKey] = moduleRecordForSummary(item);
    }

    if (!llm) {
      const skeletonCount = Object.values(generated.generated).filter((item) => item.action === 'skeleton').length;
      if (skeletonCount > 0) {
        warnings.push(
          `未配置 LLM（或使用了 --no-llm）：${skeletonCount} 个模块使用骨架占位摘要（已标注“待补充”）；配置 PSTATE_API_KEY/PSTATE_BASE_URL/PSTATE_MODEL 后重试需要重建的模块。`,
        );
      }
    }
  }

  // Refresh stale flags for every module after regeneration.
  const regeneratedKeys = new Set(Object.keys(generatedRecords));
  const staleFlagsChanged = refreshStaleFlags(paths, next, regeneratedKeys);

  // Full workspace scan: total chars for the bill + snapshot hash. Zero LLM tokens.
  const allFiles: ScannedFile[] = scanAllFiles(root, config, ctx);
  const full = fullRereadTokens(allFiles);
  const workspaceHash = workspaceHashOf(allFiles);
  const head = currentHead(root);

  const contentTouched = changes.changedPaths.length > 0 || changes.touched.length > 0;
  const baselineMoved =
    contentTouched ||
    manifest.baseline.commit !== head ||
    manifest.baseline.workspaceHash !== workspaceHash ||
    manifest.baseline.workspaceHash === null;
  if (baselineMoved) {
    next.baseline = { commit: head, workspaceHash, capturedAt: now.toISOString() };
  }

  const semanticDirty = changes.dirtyModules.length > 0;
  const needReassemble =
    semanticDirty ||
    staleFlagsChanged ||
    !fs.existsSync(paths.project) ||
    !fs.existsSync(paths.state);
  let projectUpdated = false;
  let stateUpdated = false;
  if (needReassemble) {
    reassembleDocs(paths, next, now);
    projectUpdated = true;
    stateUpdated = true;
  }

  const saved = savedTokensThisRun(full.tokens, tokensUsed);
  const bill: SyncBill = {
    filesChanged: changes.changedPaths.length,
    modulesUpdated: changes.dirtyModules.length,
    llmCalls,
    tokensUsed,
    fullRereadTokens: full.tokens,
    savedPercent: computeSavedPercent(full.tokens, tokensUsed),
  };
  const billText = formatBill(bill);

  if (!options.internal) next.stats.syncs = (next.stats.syncs ?? 0) + 1;
  next.stats.llmCalls = (next.stats.llmCalls ?? 0) + llmCalls;
  next.stats.tokensUsed = (next.stats.tokensUsed ?? 0) + tokensUsed;
  next.stats.tokensSavedEstimate = (next.stats.tokensSavedEstimate ?? 0) + saved;
  writeManifest(paths, next);

  return {
    dryRun: false,
    filesChanged: changes.changedPaths.length,
    modulesUpdated: changes.dirtyModules.length,
    changedPaths: changes.changedPaths,
    dirtyModules: changes.dirtyModules,
    dirtyReasons,
    nonsemantic: changes.nonsemantic.map((item) => ({ ...item })),
    removedModules,
    bill,
    billText,
    llmCalls,
    tokensUsed,
    warnings,
    projectUpdated,
    stateUpdated,
    manifestUpdated: true,
    nextCommand: 'pstate resume',
  };
}

/** Ensure a non-empty project name is available for assembly. */
export function projectNameFor(root: string): string {
  const name = detectProjectName(root);
  return name || path.basename(root);
}
