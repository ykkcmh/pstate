import { spawnSync } from 'node:child_process';

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Run a read-only git command. This module intentionally exposes no mutating
 * git operations: only rev-parse/diff/ls-files/log are used.
 */
export function runGit(root: string, args: string[], timeoutMs = 20_000): GitResult {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_PAGER: 'cat',
      LC_ALL: 'C',
    },
  });
  if (result.error) {
    return { ok: false, stdout: '', stderr: result.error.message };
  }
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function isGitRepo(root: string): boolean {
  const res = runGit(root, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

export function gitHead(root: string): string | null {
  const res = runGit(root, ['rev-parse', '--verify', 'HEAD']);
  if (!res.ok) return null;
  const head = res.stdout.trim();
  return /^[0-9a-f]{40,64}$/i.test(head) ? head : null;
}

function parseNulList(stdout: string): string[] {
  return stdout
    .split('\0')
    .map((item) => item.replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean);
}

/** Tracked changes between `commit` and the current working tree (renames disabled). */
export function gitDiffNames(root: string, commit: string): string[] | null {
  const res = runGit(root, ['diff', '--name-only', '-z', '--no-renames', '--relative', commit, '--']);
  if (!res.ok) return null;
  return parseNulList(res.stdout);
}

/** Untracked, non-gitignored files, relative to cwd. */
export function gitUntrackedFiles(root: string): string[] {
  const res = runGit(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (!res.ok) return [];
  return parseNulList(res.stdout);
}

/** All files currently known to git under cwd (tracked + untracked). */
export function gitAllFiles(root: string): string[] {
  const res = runGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (!res.ok) return [];
  return [...new Set(parseNulList(res.stdout))].sort();
}

/** Files with uncommitted changes (staged or unstaged) plus untracked files. */
export function gitUncommittedFiles(root: string): string[] {
  const names = new Set<string>();
  const head = gitHead(root);
  if (head) {
    const diff = runGit(root, ['diff', '--name-only', '-z', '--no-renames', '--relative', 'HEAD', '--']);
    if (diff.ok) for (const name of parseNulList(diff.stdout)) names.add(name);
    const untracked = gitUntrackedFiles(root);
    for (const name of untracked) names.add(name);
  } else {
    for (const name of gitAllFiles(root)) names.add(name);
  }
  return [...names].sort();
}

/** Aggregate per-file change frequency over recent commits. Zero cost, local git only. */
export function gitChurn(root: string, maxCommits = 200): Record<string, number> {
  const res = runGit(
    root,
    ['log', '--format=', '--name-only', '--no-renames', '--relative', '-n', String(maxCommits)],
    30_000,
  );
  if (!res.ok) return {};
  const counts: Record<string, number> = {};
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/\\/g, '/');
    if (!line) continue;
    counts[line] = (counts[line] ?? 0) + 1;
  }
  return counts;
}
