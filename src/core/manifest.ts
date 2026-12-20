import fs from 'node:fs';
import path from 'node:path';
import { PstateError } from './errors.js';
import type { StatePaths } from './paths.js';
import type { Manifest } from './types.js';

export function emptyManifest(capturedAt: string): Manifest {
  return {
    version: 1,
    baseline: { commit: null, workspaceHash: null, capturedAt },
    files: {},
    modules: {},
    task: { current: null, next: null },
    stats: { syncs: 0, llmCalls: 0, tokensUsed: 0, tokensSavedEstimate: 0 },
  };
}

export function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) out[key] = record[key]!;
  return out;
}

export function normalizeManifest(manifest: Manifest): Manifest {
  return {
    version: 1,
    baseline: { ...manifest.baseline },
    files: sortedRecord(manifest.files),
    modules: sortedRecord(manifest.modules),
    task: { current: manifest.task.current, next: manifest.task.next },
    stats: { ...manifest.stats },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateManifest(value: unknown, filePath: string): Manifest {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.baseline) ||
    !isRecord(value.files) ||
    !isRecord(value.modules) ||
    !isRecord(value.task) ||
    !isRecord(value.stats)
  ) {
    throw new PstateError(
      `Invalid manifest: ${filePath}`,
      'Run `pstate init --force` to rebuild .project-state, or restore manifest.json from git.',
    );
  }
  return value as unknown as Manifest;
}

export function readManifest(paths: StatePaths): Manifest {
  if (!fs.existsSync(paths.manifest)) {
    throw new PstateError(
      `No pstate state found at ${paths.stateDir}.`,
      'Run `pstate init` first, or check the "dir" setting in .pstaterc.json.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
  } catch (error) {
    throw new PstateError(
      `Cannot parse manifest ${paths.manifest}: ${(error as Error).message}`,
      'Run `pstate init --force` to rebuild the state, or restore manifest.json from git.',
    );
  }
  return validateManifest(parsed, paths.manifest);
}

export function writeManifest(paths: StatePaths, manifest: Manifest): void {
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.writeFileSync(paths.manifest, `${JSON.stringify(normalizeManifest(manifest), null, 2)}\n`, 'utf8');
}

export function writeTextFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

export function readTextIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function summaryAbsPath(paths: StatePaths, summaryFile: string): string {
  // summaryFile comes from our own manifest; still keep it inside the state dir.
  const abs = path.resolve(paths.stateDir, summaryFile);
  const rel = path.relative(paths.stateDir, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new PstateError(`Invalid summary file path in manifest: ${summaryFile}`, 'Run `pstate init --force`.');
  }
  return abs;
}

export function readSummary(paths: StatePaths, summaryFile: string): string | null {
  try {
    return fs.readFileSync(summaryAbsPath(paths, summaryFile), 'utf8');
  } catch {
    return null;
  }
}

export function writeSummary(paths: StatePaths, summaryFile: string, content: string): void {
  writeTextFile(summaryAbsPath(paths, summaryFile), content.endsWith('\n') ? content : `${content}\n`);
}
