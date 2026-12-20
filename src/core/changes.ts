import fs from 'node:fs';
import path from 'node:path';
import { extractSkeleton, interfaceHashOf } from '../extractors/index.js';
import { buildIgnoreContext, isIgnoredPath, isSensitivePath, readScannableFile, walkProjectFiles } from './files.js';
import { gitDiffNames, gitHead, gitUntrackedFiles, isGitRepo } from './git.js';
import { sha256 } from './hash.js';
import { moduleKeyForFile } from './paths.js';
import type {
  ChangeSet,
  DirtyReason,
  FileRecord,
  Manifest,
  NonsemanticChange,
  PstateConfig,
  ScannedFile,
  SemanticChange,
} from './types.js';

export function workspaceHashOf(files: Array<{ relPath: string; contentHash: string }>): string {
  const lines = files
    .map((file) => `${file.relPath}\0${file.contentHash}`)
    .sort();
  return sha256(lines.join('\n'));
}

export function fullRereadTokens(files: Array<{ content: string }>): { chars: number; tokens: number } {
  const chars = files.reduce((sum, file) => sum + file.content.length, 0);
  return { chars, tokens: Math.ceil(chars / 4) };
}

export function readWorkspaceHash(root: string, config: PstateConfig): string {
  const ctx = buildIgnoreContext(root, config);
  const files: Array<{ relPath: string; contentHash: string }> = [];
  for (const raw of walkProjectFiles(ctx)) {
    const scanned = readScannableFile(root, raw.relPath, ctx, { size: raw.size, mtime: raw.mtime });
    if (scanned) files.push({ relPath: raw.relPath, contentHash: scanned.contentHash });
  }
  return workspaceHashOf(files);
}

export interface DetectOptions {
  root: string;
  config: PstateConfig;
  manifest: Manifest;
}

interface CandidateResult {
  update?: FileRecord | null;
  touched?: { relPath: string; size: number; mtime: number };
  semantic?: SemanticChange;
  nonsemantic?: NonsemanticChange;
  deleted?: boolean;
  changed?: boolean;
}

function buildRecord(relPath: string, scanned: ScannedFile, config: PstateConfig, extractedOk: boolean, ifaceHash: string | null): FileRecord {
  void extractedOk;
  return {
    size: scanned.size,
    mtime: scanned.mtime,
    contentHash: scanned.contentHash,
    ifaceHash,
    module: moduleKeyForFile(relPath, config.moduleDepth),
  };
}

function classifyPresent(
  relPath: string,
  old: FileRecord | null,
  scanned: ScannedFile,
  config: PstateConfig,
): CandidateResult {
  const module = moduleKeyForFile(relPath, config.moduleDepth);

  if (old && old.contentHash === scanned.contentHash) {
    if (old.size !== scanned.size || old.mtime !== scanned.mtime) {
      return {
        touched: { relPath, size: scanned.size, mtime: scanned.mtime },
        update: { ...old, size: scanned.size, mtime: scanned.mtime, module },
      };
    }
    return {};
  }

  // Sensitive files only ever contribute a content hash. Their contents are
  // never parsed, harvested, or sent to an LLM.
  if (isSensitivePath(relPath)) {
    return {
      changed: true,
      update: buildRecord(relPath, scanned, config, false, null),
      nonsemantic: {
        relPath,
        module,
        kind: old ? 'modified' : 'added',
        reason: 'sensitive-file',
      },
    };
  }

  const extracted = extractSkeleton(relPath, scanned.content);
  const newIfaceHash = interfaceHashOf(extracted);
  const update = buildRecord(relPath, scanned, config, extracted.ok, newIfaceHash);

  if (old && old.ifaceHash !== null && newIfaceHash === old.ifaceHash) {
    return {
      changed: true,
      update,
      nonsemantic: {
        relPath,
        module,
        kind: 'modified',
        reason: 'interface-unchanged',
      },
    };
  }

  const reason = old ? (old.ifaceHash !== null ? 'interface-changed' : 'plain-changed') : 'new-file';
  return {
    changed: true,
    update,
    semantic: {
      relPath,
      module,
      kind: old ? 'modified' : 'added',
      oldRecord: old,
      file: scanned,
      extracted,
      reason,
    },
  };
}

function classifyAbsent(relPath: string, old: FileRecord): CandidateResult {
  const module = old.module;
  if (isSensitivePath(relPath)) {
    return {
      changed: true,
      deleted: true,
      update: null,
      nonsemantic: { relPath, module, kind: 'deleted', reason: 'sensitive-file' },
    };
  }
  return {
    changed: true,
    deleted: true,
    update: null,
    semantic: {
      relPath,
      module,
      kind: 'deleted',
      oldRecord: old,
      reason: 'deleted-file',
    },
  };
}

/**
 * Detect actual changes relative to manifest. Zero tokens.
 * - Git (valid baseline commit): git diff --name-only + untracked files.
 * - Git without a usable baseline or non-git: stat-gated walk, reading only
 *   files whose (size, mtime) differ or that are new.
 */
export function detectChanges({ root, config, manifest }: DetectOptions): ChangeSet {
  const ctx = buildIgnoreContext(root, config);
  const git = isGitRepo(root);
  const head = git ? gitHead(root) : null;

  const results = new Map<string, CandidateResult>();
  let usedGit = false;

  let gitCandidates: string[] | null = null;
  if (git && manifest.baseline.commit) {
    const diff = gitDiffNames(root, manifest.baseline.commit);
    if (diff) {
      gitCandidates = [...new Set([...diff, ...gitUntrackedFiles(root)])].sort();
      usedGit = true;
    }
  }

  if (usedGit && gitCandidates) {
    for (const rel of gitCandidates) {
      if (!rel || rel.startsWith('../') || rel.startsWith('/') || rel.includes('/../')) continue;
      const old = manifest.files[rel] ?? null;
      const abs = path.join(root, ...rel.split('/'));
      let exists = false;
      try {
        exists = fs.statSync(abs).isFile();
      } catch {
        exists = false;
      }
      if (exists && !isIgnoredPath(rel, ctx, false)) {
        const scanned = readScannableFile(root, rel, ctx);
        if (scanned) {
          results.set(rel, classifyPresent(rel, old, scanned, config));
          continue;
        }
      }
      if (old) results.set(rel, classifyAbsent(rel, old));
    }
  } else {
    // Stat-gated full walk (non-git project, first sync, or unusable git baseline).
    const rawMap = new Map(walkProjectFiles(ctx).map((raw) => [raw.relPath, raw]));
    const candidates = new Set<string>([...Object.keys(manifest.files), ...rawMap.keys()]);
    for (const rel of [...candidates].sort()) {
      const old = manifest.files[rel] ?? null;
      const raw = rawMap.get(rel);
      if (raw && old && raw.size === old.size && raw.mtime === old.mtime) continue; // unchanged stat, zero read
      if (raw) {
        const scanned = readScannableFile(root, rel, ctx, { size: raw.size, mtime: raw.mtime });
        if (scanned) {
          results.set(rel, classifyPresent(rel, old, scanned, config));
          continue;
        }
      }
      if (old) results.set(rel, classifyAbsent(rel, old));
    }
  }

  const semantic: SemanticChange[] = [];
  const nonsemantic: NonsemanticChange[] = [];
  const changedPaths: string[] = [];
  const deletedPaths: string[] = [];
  const fileUpdates: Record<string, FileRecord | null> = {};
  const touched: Array<{ relPath: string; size: number; mtime: number }> = [];

  for (const rel of [...results.keys()].sort()) {
    const result = results.get(rel)!;
    if (result.update !== undefined) fileUpdates[rel] = result.update;
    if (result.touched) touched.push(result.touched);
    if (result.changed) changedPaths.push(rel);
    if (result.deleted) deletedPaths.push(rel);
    if (result.semantic) semantic.push(result.semantic);
    if (result.nonsemantic) nonsemantic.push(result.nonsemantic);
  }

  const dirtyReasons: Record<string, DirtyReason[]> = {};
  const dirtySet = new Set<string>();
  for (const change of semantic) {
    dirtySet.add(change.module);
    const list = dirtyReasons[change.module] ?? [];
    const isNewModule = !manifest.modules[change.module];
    const kind = isNewModule ? 'new-module' : change.reason ?? 'interface-changed';
    list.push({ file: change.relPath, kind });
    dirtyReasons[change.module] = list;
  }
  const dirtyModules = [...dirtySet].sort();
  for (const moduleKey of dirtyModules) {
    const seen = new Set<string>();
    dirtyReasons[moduleKey] = dirtyReasons[moduleKey]!.filter((reason) => {
      const key = `${reason.file}\0${reason.kind}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  return {
    semantic,
    nonsemantic,
    changedPaths,
    deletedPaths,
    dirtyModules,
    dirtyReasons,
    fileUpdates,
    touched,
    usedGit,
  };
}

/** Current git HEAD, if the project is a git repository. */
export function currentHead(root: string): string | null {
  return isGitRepo(root) ? gitHead(root) : null;
}
