import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectChanges, fullRereadTokens, workspaceHashOf } from '../src/core/changes.js';
import { isBuiltinIgnored, isIgnoredPath, isSensitivePath, buildIgnoreContext, scanAllFiles } from '../src/core/files.js';
import { initProject } from '../src/core/init.js';
import { syncProject } from '../src/core/sync.js';
import { extractSkeleton } from '../src/extractors/index.js';
import { cleanEnv, commitAll, configFor, headOf, initGit, makeTempProject, manifestOf, removeFile, writeFile, writeFiles } from './helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempProject(prefix = 'pstate-changes-') {
  const project = makeTempProject(prefix);
  cleanup.push(project.cleanup);
  return project;
}

function baseFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'changes-fixture', description: 'Fixture project for change detection', main: 'src/auth/login.ts' }, null, 2),
    'README.md': '# Changes fixture\n\nA small project used to test incremental change detection.\n',
    'src/auth/login.ts': 'export function login(username: string, password: string): boolean { return Boolean(username && password); }\nexport function logout(): void {}\n',
    'src/auth/session.ts': 'export function createSession(userId: string): string { return userId; }\nexport function getSession(id: string): string | null { return id; }\n',
    'src/ui/button.ts': 'export function Button(label: string): string { return label; }\n',
    'src/auth/.env': 'JWT_SECRET=first-secret-value\n',
    'vendor/lib.ts': 'export const vendored = 1;\n',
    'package-lock.json': '{"lockfileVersion": 3}\n',
    'src/bundle.min.js': 'export const minified=1;console.log("this is a generated minified bundle that should be ignored");\n',
    'ignored/secret.ts': 'export const ignoredByGitignore = true;\n',
    '.gitignore': 'ignored/\nsrc/auth/.env\n',
  };
}

async function initFixture(root: string, extraEnv: Record<string, string> = {}) {
  return initProject({
    cwd: root,
    goal: 'Fixture goal',
    current: 'Do fixture work',
    done: 'npm test',
    noLlm: true,
    maxModules: 20,
    env: cleanEnv(extraEnv),
    now: () => new Date('2026-12-20T08:00:00.000Z'),
  });
}

const bump = (rel: string): void => {
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(rel, future, future);
};

describe('built-in ignore and sensitivity tables', () => {
  it('ignores vendor, node_modules, dist, lock files, minified bundles, binaries and the state dir', () => {
    for (const rel of [
      'node_modules/pkg/index.js',
      'dist/app.js',
      'vendor/lib.ts',
      'package-lock.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'src/bundle.min.js',
      'src/logo.png',
      'src/archive.zip',
      '.project-state/manifest.json',
      'custom-state/modules/a.md',
      '.pstaterc.json',
      '.gitignore',
    ]) {
      expect(isBuiltinIgnored(rel, rel.startsWith('custom-state') ? 'custom-state' : '.project-state'), rel).toBe(true);
    }
    for (const rel of ['src/lock.ts', 'src/auth/lockfile.ts', 'src/auth/login.ts', 'README.md']) {
      expect(isBuiltinIgnored(rel, '.project-state'), rel).toBe(false);
    }
    expect(isSensitivePath('.env')).toBe(true);
    expect(isSensitivePath('config/.env.production')).toBe(true);
    expect(isSensitivePath('src/credentials.json')).toBe(true);
    expect(isSensitivePath('certs/server.pem')).toBe(true);
    expect(isSensitivePath('certs/server.key')).toBe(true);
    expect(isSensitivePath('src/auth/login.ts')).toBe(false);
  });

  it('skips binary, oversized and minified files in full scans', () => {
    const project = tempProject();
    writeFiles(project.root, {
      'src/a.ts': 'export const a = 1;\n',
      'src/pic.png': 'not-really-a-png-but-ignored-by-extension',
      'src/min.js': `export const x=1;${'var a=1;'.repeat(600)}\n`,
      'src/huge.txt': 'x'.repeat(1024 * 1024 + 10),
    });
    fs.writeFileSync(path.join(project.root, 'src', 'nul.dat'), Buffer.from([1, 0, 2, 3]));
    const files = scanAllFiles(project.root, configFor(project.root));
    expect(files.map((f) => f.relPath)).toEqual(['src/a.ts']);
  });
});

describe('git change detection', () => {
  it('uses git diff + untracked files, respects ignore rules and classifies semantic vs non-semantic changes', async () => {
    const project = tempProject();
    const root = project.root;
    initGit(root);
    writeFiles(root, baseFiles());
    const baseCommit = commitAll(root, 'initial');
    const init = await initFixture(root);
    const manifest = manifestOf(root);

    expect(manifest.baseline.commit).toBe(baseCommit);
    // Tracked-but-ignored files are skipped by the built-in table.
    expect(Object.keys(manifest.files).sort()).toEqual(
      ['README.md', 'package.json', 'src/auth/login.ts', 'src/auth/session.ts', 'src/ui/button.ts'].sort(),
    );
    expect(manifest.files['src/auth/.env']).toBeUndefined();
    expect(init.modulesTotal).toBeGreaterThan(0);

    // 1) comment-only + signature change + new files + deleted file + sensitive edit
    writeFile(root, 'src/auth/login.ts', '// a harmless leading comment\nexport function login(username: string, password: string): boolean { const ok = Boolean(username && password); return ok; }\nexport function logout(): void {}\n');
    writeFile(root, 'src/auth/session.ts', 'export function createSession(userId: string, ttlSeconds: number): string { return userId; }\nexport function getSession(id: string): string | null { return id; }\n');
    writeFile(root, 'src/auth/oauth.ts', 'export function oauth(provider: string): string { return provider; }\n');
    writeFile(root, 'src/ui/modal.ts', 'export function Modal(title: string): string { return title; }\n');
    removeFile(root, 'src/ui/button.ts');
    writeFile(root, 'src/auth/.env', 'JWT_SECRET=second-secret-value\n');
    writeFile(root, 'docs/guide.md', '# Guide\n\nA new plain-text module.\n');
    // Everything below must be ignored (gitignore / built-in table).
    writeFile(root, 'vendor/new.ts', 'export const vendorNew = 1;\n');
    writeFile(root, 'ignored/new.ts', 'export const ignoredNew = 1;\n');
    writeFile(root, 'package-lock.json', '{"lockfileVersion": 3, "changed": true}\n');
    writeFile(root, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
    writeFile(root, 'src/logo.png', 'PNG');
    fs.writeFileSync(path.join(root, 'docs', 'huge.bin'), Buffer.concat([Buffer.from('abc'), Buffer.alloc(0)]));

    const changes = detectChanges({ root, config: configFor(root), manifest });
    expect(changes.usedGit).toBe(true);
    expect(changes.changedPaths).toEqual(['docs/guide.md', 'src/auth/login.ts', 'src/auth/oauth.ts', 'src/auth/session.ts', 'src/ui/button.ts', 'src/ui/modal.ts']);
    expect(changes.dirtyModules).toEqual(['docs', 'src/auth', 'src/ui']);

    const loginChange = changes.nonsemantic.find((c) => c.relPath === 'src/auth/login.ts');
    expect(loginChange).toMatchObject({ kind: 'modified', reason: 'interface-unchanged', module: 'src/auth' });
    expect(changes.fileUpdates['src/auth/login.ts']?.ifaceHash).toBe(manifest.files['src/auth/login.ts']?.ifaceHash);
    expect(changes.fileUpdates['src/auth/login.ts']?.contentHash).not.toBe(manifest.files['src/auth/login.ts']?.contentHash);

    const oauthChange = changes.semantic.find((c) => c.relPath === 'src/auth/oauth.ts');
    expect(oauthChange).toMatchObject({ kind: 'added', module: 'src/auth', reason: 'new-file' });
    expect(oauthChange?.extracted?.symbols).toEqual(['oauth']);

    const deleted = changes.semantic.find((c) => c.relPath === 'src/ui/button.ts');
    expect(deleted).toMatchObject({ kind: 'deleted', module: 'src/ui', reason: 'deleted-file' });
    expect(changes.fileUpdates['src/ui/button.ts']).toBeNull();

    expect(changes.dirtyReasons['src/auth']).toEqual(
      expect.arrayContaining([
        { file: 'src/auth/session.ts', kind: 'interface-changed' },
        { file: 'src/auth/oauth.ts', kind: 'new-file' },
      ]),
    );
    expect(changes.dirtyReasons['docs']).toEqual([{ file: 'docs/guide.md', kind: 'new-module' }]);
    expect(changes.dirtyReasons['src/auth']!.some((r) => r.file === 'src/auth/login.ts')).toBe(false);

    // Sensitive file is only hash-tracked; no outdated .gitignore entry => tracked in manifest when not ignored.
    const filesWithoutEnvIgnore = { ...baseFiles() };
    delete filesWithoutEnvIgnore['.gitignore'];
    expect(filesWithoutEnvIgnore['src/auth/.env']).toBeDefined();
  }, 30_000);

  it('tracks sensitive .env changes by hash only and never marks the module dirty', async () => {
    const project = tempProject();
    const root = project.root;
    initGit(root);
    const files = baseFiles();
    files['.gitignore'] = 'ignored/\n';
    writeFiles(root, files);
    commitAll(root, 'initial');
    await initFixture(root);
    const manifest = manifestOf(root);
    expect(manifest.files['src/auth/.env']).toBeDefined();
    expect(manifest.files['src/auth/.env']?.ifaceHash).toBeNull();

    writeFile(root, 'src/auth/.env', 'JWT_SECRET=rotated-secret\n');
    const changes = detectChanges({ root, config: configFor(root), manifest });
    expect(changes.changedPaths).toEqual(['src/auth/.env']);
    expect(changes.dirtyModules).toEqual([]);
    expect(changes.nonsemantic).toEqual([
      { relPath: 'src/auth/.env', module: 'src/auth', kind: 'modified', reason: 'sensitive-file' },
    ]);
    expect(changes.semantic).toEqual([]);
    expect(changes.fileUpdates['src/auth/.env']?.ifaceHash).toBeNull();
    expect(changes.fileUpdates['src/auth/.env']?.contentHash).not.toBe(manifest.files['src/auth/.env']?.contentHash);
  });

  it('does not re-report dirty files already absorbed into the baseline commit/worktree snapshot', async () => {
    const project = tempProject();
    const root = project.root;
    initGit(root);
    writeFiles(root, baseFiles());
    commitAll(root, 'initial');
    await initFixture(root);

    // First sync absorbs an uncommitted signature edit while baseline.commit stays at HEAD.
    writeFile(root, 'src/auth/session.ts', 'export function createSession(userId: string, ttl: number): string { return userId; }\nexport function getSession(id: string): string | null { return id; }\n');
    const firstSync = await syncProject({ cwd: root, noLlm: true, env: cleanEnv(), now: () => new Date('2026-12-20T08:05:00.000Z') });
    expect(firstSync.filesChanged).toBe(1);
    expect(manifestOf(root).baseline.commit).toBe(headOf(root));
    expect(manifestOf(root).baseline.workspaceHash).not.toBeNull();

    let changes = detectChanges({ root, config: configFor(root), manifest: manifestOf(root) });
    expect(changes.changedPaths).toEqual([]);
    expect(changes.dirtyModules).toEqual([]);

    writeFile(root, 'src/auth/session.ts', '// comment only after baseline\nexport function createSession(userId: string, ttl: number): string { const out = userId; return out; }\nexport function getSession(id: string): string | null { return id; }\n');
    changes = detectChanges({ root, config: configFor(root), manifest: manifestOf(root) });
    expect(changes.changedPaths).toEqual(['src/auth/session.ts']);
    expect(changes.dirtyModules).toEqual([]);
    expect(changes.nonsemantic[0]?.reason).toBe('interface-unchanged');

    writeFile(root, 'src/auth/session.ts', 'export function createSession(userId: string, ttl: number, scope: string): string { return userId; }\nexport function getSession(id: string): string | null { return id; }\n');
    changes = detectChanges({ root, config: configFor(root), manifest: manifestOf(root) });
    expect(changes.dirtyModules).toEqual(['src/auth']);
    expect(changes.semantic[0]?.reason).toBe('interface-changed');
  });
});

describe('non-git stat-based change detection', () => {
  it('reads only files whose (size, mtime) changed, then confirms by content hash', async () => {
    const project = tempProject('pstate-nongit-');
    const root = project.root;
    writeFiles(root, {
      'README.md': '# Worker\n\nA non-git project used to test stat-based detection.\n',
      'src/auth/login.ts': 'export function login(user: string): boolean { return Boolean(user); }\n',
      'src/worker/job.ts': 'export function runJob(id: string): void {}\n',
      'package-lock.json': '{"lock": true}\n',
    });
    await initProject({ cwd: root, goal: 'G', current: 'C', done: 'npm test', noLlm: true, env: cleanEnv(), now: () => new Date('2026-12-20T08:00:00.000Z') });
    const manifest = manifestOf(root);
    expect(manifest.baseline.commit).toBeNull();
    expect(fs.existsSync(path.join(root, '.git'))).toBe(false);

    // No changes: stat matches, nothing is read as changed.
    let changes = detectChanges({ root, config: configFor(root), manifest });
    expect(changes.usedGit).toBe(false);
    expect(changes.changedPaths).toEqual([]);

    // Touch README without changing content: stat changed, content hash confirms no change.
    const readme = path.join(root, 'README.md');
    bump(readme);
    changes = detectChanges({ root, config: configFor(root), manifest });
    expect(changes.changedPaths).toEqual([]);
    expect(changes.touched).toEqual([{ relPath: 'README.md', size: fs.statSync(readme).size, mtime: Math.floor(fs.statSync(readme).mtimeMs) }]);

    // Comment-only code edit: non-semantic.
    const login = path.join(root, 'src/auth/login.ts');
    writeFile(root, 'src/auth/login.ts', '// comment\nexport function login(user: string): boolean { const ok = Boolean(user); return ok; }\n');
    bump(login);
    changes = detectChanges({ root, config: configFor(root), manifest });
    expect(changes.changedPaths).toEqual(['src/auth/login.ts']);
    expect(changes.dirtyModules).toEqual([]);
    expect(changes.nonsemantic[0]).toMatchObject({ relPath: 'src/auth/login.ts', reason: 'interface-unchanged' });

    // Signature change + new file + plain text deletion.
    const job = path.join(root, 'src/worker/job.ts');
    writeFile(root, 'src/worker/job.ts', 'export function runJob(id: string, retries: number): void {}\n');
    bump(job);
    writeFile(root, 'src/worker/retry.ts', 'export function retry(id: string): void {}\n');
    removeFile(root, 'README.md');
    fs.writeFileSync(path.join(root, 'src/logo.png'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(root, 'src/blob.bin'), Buffer.from([1, 0, 2]));
    writeFile(root, 'src/min.js', `export const a=1;${'var b=1;'.repeat(600)}\n`);
    writeFile(root, 'src/huge.txt', 'x'.repeat(1024 * 1024 + 1));
    changes = detectChanges({ root, config: configFor(root), manifest });
    expect(changes.changedPaths).toEqual(['README.md', 'src/auth/login.ts', 'src/worker/job.ts', 'src/worker/retry.ts']);
    expect(changes.dirtyModules).toEqual(['.', 'src/worker']);
    expect(changes.nonsemantic).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ relPath: 'src/auth/login.ts', reason: 'interface-unchanged' }),
      ]),
    );
    expect(changes.dirtyReasons['.']).toEqual([{ file: 'README.md', kind: 'deleted-file' }]);
    expect(changes.dirtyReasons['src/worker']).toEqual(
      expect.arrayContaining([
        { file: 'src/worker/job.ts', kind: 'interface-changed' },
        { file: 'src/worker/retry.ts', kind: 'new-file' },
      ]),
    );
  });

  it('syncs a comment-only non-git edit with zero LLM calls and zero summary rewrites', async () => {
    const project = tempProject('pstate-nongit2-');
    const root = project.root;
    writeFiles(root, baseFiles());
    await initProject({
      cwd: root,
      goal: 'G',
      current: 'C',
      done: 'npm test',
      noLlm: false,
      llm: null,
      env: cleanEnv(),
      now: () => new Date('2026-12-20T08:00:00.000Z'),
    });
    const before = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_auth.md'), 'utf8');
    const loginPath = path.join(root, 'src/auth/login.ts');
    writeFile(root, 'src/auth/login.ts', '// harmless comment only\nexport function login(username: string, password: string): boolean { const ok = Boolean(username && password); return ok; }\nexport function logout(): void {}\n');
    bump(loginPath);
    const result = await syncProject({ cwd: root, env: cleanEnv(), now: () => new Date('2026-12-20T08:05:00.000Z') });
    expect(result.filesChanged).toBe(1);
    expect(result.modulesUpdated).toBe(0);
    expect(result.llmCalls).toBe(0);
    expect(result.bill.llmCalls).toBe(0);
    expect(result.billText).toContain('1 files changed, 0 modules semantically updated');
    expect(fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_auth.md'), 'utf8')).toBe(before);
    expect(manifestOf(root).files['src/auth/login.ts']?.contentHash).toBeDefined();
  });
});

describe('workspace hash and full re-read estimate helpers', () => {
  it('hashes sorted path+content pairs and estimates chars/4', () => {
    expect(workspaceHashOf([{ relPath: 'b', contentHash: '2' }, { relPath: 'a', contentHash: '1' }])).toBe(
      workspaceHashOf([{ relPath: 'a', contentHash: '1' }, { relPath: 'b', contentHash: '2' }]),
    );
    expect(fullRereadTokens([{ content: '12345' }, { content: 'abcdefg' }])).toEqual({ chars: 12, tokens: 3 });
    expect(fullRereadTokens([])).toEqual({ chars: 0, tokens: 0 });
  });

  it('extractor sanity: unsupported files produce no interface hash', () => {
    expect(extractSkeleton('data.json', '{"a":1}').ok).toBe(false);
    const ctx = buildIgnoreContext(process.cwd(), configFor(process.cwd()));
    expect(isIgnoredPath('node_modules/x.js', ctx)).toBe(true);
  });
});
