import path from 'node:path';
import type { PstateConfig } from './types.js';

/** All paths inside .project-state for a given config. */
export interface StatePaths {
  root: string;
  stateDir: string;
  project: string;
  state: string;
  manifest: string;
  modulesDir: string;
  historyDir: string;
}

export function toPosix(input: string): string {
  return input.replace(/\\/g, '/');
}

export function statePaths(root: string, config: PstateConfig): StatePaths {
  const stateDir = path.resolve(root, config.dir);
  return {
    root,
    stateDir,
    project: path.join(stateDir, 'PROJECT.md'),
    state: path.join(stateDir, 'STATE.md'),
    manifest: path.join(stateDir, 'manifest.json'),
    modulesDir: path.join(stateDir, 'modules'),
    historyDir: path.join(stateDir, 'history'),
  };
}

/** Convert an absolute path to a project-relative POSIX path. */
export function relFromAbs(root: string, absPath: string): string {
  return toPosix(path.relative(root, absPath));
}

/** Module key for a project-relative POSIX file path. */
export function moduleKeyForFile(relPath: string, moduleDepth: number): string {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length <= 1) return '.';
  return parts.slice(0, Math.min(moduleDepth, parts.length - 1)).join('/');
}

/** Summary file path relative to the state directory. Always POSIX separators. */
export function summaryFileForModule(moduleKey: string): string {
  if (moduleKey === '.') return 'modules/_root.md';
  return `modules/${moduleKey.replace(/\//g, '_')}.md`;
}
