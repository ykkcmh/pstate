import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeSavedPercent, formatBill, formatCompactTokens, savedTokensThisRun } from '../src/core/bill.js';
import { scanAllFiles } from '../src/core/files.js';
import { fullRereadTokens } from '../src/core/changes.js';
import { initProject } from '../src/core/init.js';
import { estimatePromptTokens } from '../src/core/llm.js';
import { readManifest, writeManifest } from '../src/core/manifest.js';
import { buildModuleMaterial, loadModuleInputs } from '../src/core/materials.js';
import { statePaths } from '../src/core/paths.js';
import { generateSummaries } from '../src/core/summaryPipeline.js';
import { describeDryRun, syncProject } from '../src/core/sync.js';
import {
  FakeLlm,
  cleanEnv,
  configFor,
  makeTempProject,
  manifestOf,
  parseRequestModules,
  sleep,
  writeFile,
  writeFiles,
} from './helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempProject(prefix = 'pstate-sync-') {
  const project = makeTempProject(prefix);
  cleanup.push(project.cleanup);
  return project;
}

let bumpTick = 0;
function bump(rel: string): void {
  bumpTick += 1;
  const future = new Date(Date.now() + 60_000 + bumpTick * 1000);
  fs.utimesSync(rel, future, future);
}

function bumpAt(root: string, rel: string): void {
  bump(path.join(root, ...rel.split('/')));
}

const FIXED_NOW = () => new Date('2026-12-20T08:00:00.000Z');

function syncFixtureFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'sync-fixture', version: '1.0.0', description: 'Sync fixture app' }, null, 2),
    'README.md': '# Sync fixture\n\nA small fixture for incremental sync tests.\n',
    '.env': 'ROOT_SECRET=TOP_SECRET_ROOT_VALUE\n',
    'src/auth/README.md': '# Auth\n\nHandles user login and logout. Main exports: login, logout, AuthError.\n',
    'src/auth/login.ts': [
      '/** Auth module: exports login, logout, AuthError. */',
      'export function login(username: string, password: string): boolean { return Boolean(username && password); }',
      'export function logout(): void {}',
      'export class AuthError extends Error {}',
      '',
    ].join('\n'),
    'src/billing/charge.ts': [
      'export function charge(amount: number): string { return String(amount); }',
      'export function refund(id: string): boolean { return Boolean(id); }',
      '',
    ].join('\n'),
    'src/billing/credentials.ts': 'export const STRIPE_KEY = "SUPER_SECRET_STRIPE_KEY_VALUE";\n',
    'src/users/profile.ts': [
      'export function getProfile(id: string): string { return id; }',
      'export function updateProfile(id: string, name: string): void { name.toUpperCase(); }',
      '',
    ].join('\n'),
  };
}

interface SyncFixture {
  root: string;
  initFake: FakeLlm;
}

async function setupSyncFixture(): Promise<SyncFixture> {
  const project = tempProject();
  const root = project.root;
  writeFiles(root, syncFixtureFiles());
  const initFake = new FakeLlm({ tokensPerCall: 1200 });
  await initProject({
    cwd: root,
    goal: 'Ship incremental sync',
    current: 'Work on billing',
    done: 'npm test',
    maxModules: 20,
    llm: initFake,
    env: cleanEnv(),
    now: FIXED_NOW,
  });
  return { root, initFake };
}

function fileSnapshot(root: string, relInState: string): { mtimeMs: number; content: string } {
  const abs = path.join(root, '.project-state', ...relInState.split('/'));
  const stat = fs.statSync(abs);
  return { mtimeMs: stat.mtimeMs, content: fs.readFileSync(abs, 'utf8') };
}

describe('sync --dry-run plan (M1)', () => {
  it('reports which modules would be rebuilt and why without LLM calls or writes', async () => {
    const { root } = await setupSyncFixture();
    await sleep(20);
    const before = {
      manifest: fileSnapshot(root, 'manifest.json'),
      project: fileSnapshot(root, 'PROJECT.md'),
      state: fileSnapshot(root, 'STATE.md'),
      billing: fileSnapshot(root, 'modules/src_billing.md'),
    };
    // comment-only edit (auth) + signature change (billing) + new plain-text module (docs) + new file (users)
    writeFile(root, 'src/auth/login.ts', [
      '/** Auth module: exports login, logout, AuthError. */',
      'export function login(username: string, password: string): boolean { const r = Boolean(username && password); return r; }',
      'export function logout(): void {}',
      'export class AuthError extends Error {}',
      '',
    ].join('\n'));
    bumpAt(root, 'src/auth/login.ts');
    writeFile(root, 'src/billing/charge.ts', [
      'export function charge(amount: number, currency: string): string { return currency + amount; }',
      'export function refund(id: string): boolean { return Boolean(id); }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/billing/charge.ts');
    writeFile(root, 'src/users/prefs.ts', 'export function getPrefs(id: string): string[] { return [id]; }\n');
    writeFile(root, 'docs/guide.md', '# Guide\n\nPlain text docs module.\n');

    const fake = new FakeLlm();
    const result = await syncProject({ cwd: root, dryRun: true, llm: fake, env: cleanEnv(), now: () => new Date('2026-12-20T09:58:00.000Z') });
    expect(fake.calls).toBe(0);
    expect(result.dryRun).toBe(true);
    expect(result.filesChanged).toBe(4);
    expect(result.modulesUpdated).toBe(3);
    expect(result.dirtyModules).toEqual(['docs', 'src/billing', 'src/users']);
    expect(result.dirtyReasons['src/billing']).toEqual([{ file: 'src/billing/charge.ts', kind: 'interface-changed' }]);
    expect(result.dirtyReasons['src/users']).toEqual([{ file: 'src/users/prefs.ts', kind: 'new-file' }]);
    expect(result.dirtyReasons['docs']).toEqual([{ file: 'docs/guide.md', kind: 'new-module' }]);
    expect(result.nonsemantic).toEqual([
      { relPath: 'src/auth/login.ts', module: 'src/auth', kind: 'modified', reason: 'interface-unchanged' },
    ]);

    const plan = describeDryRun(result);
    expect(plan).toContain('pstate sync --dry-run: 4 files changed, 3 modules would be rebuilt.');
    expect(plan).toContain('- src/billing: src/billing/charge.ts（导出接口/签名变化）');
    expect(plan).toContain('- src/users: src/users/prefs.ts（新增文件）');
    expect(plan).toContain('- docs: docs/guide.md（新模块）');
    expect(plan).toContain('非语义变更 src/auth/login.ts');
    expect(plan).toContain('Next: pstate sync');

    // dry-run wrote nothing at all.
    expect(fileSnapshot(root, 'manifest.json')).toEqual(before.manifest);
    expect(fileSnapshot(root, 'PROJECT.md')).toEqual(before.project);
    expect(fileSnapshot(root, 'STATE.md')).toEqual(before.state);
    expect(fileSnapshot(root, 'modules/src_billing.md')).toEqual(before.billing);
    expect(fs.existsSync(path.join(root, '.project-state', 'modules', 'docs.md'))).toBe(false);
  });
});

describe('cost bill formatting', () => {
  it('matches the SPEC §12 example and compact number rules', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(999)).toBe('999');
    expect(formatCompactTokens(6800)).toBe('6.8k');
    expect(formatCompactTokens(12000)).toBe('12k');
    expect(formatCompactTokens(1_200_000)).toBe('1.2M');
    const bill = formatBill({
      filesChanged: 12,
      modulesUpdated: 2,
      llmCalls: 1,
      tokensUsed: 6800,
      fullRereadTokens: 1_200_000,
      savedPercent: computeSavedPercent(1_200_000, 6800),
    });
    expect(bill).toBe(
      'pstate sync: 12 files changed, 2 modules semantically updated,\n' +
        'LLM: 1 call, ~6.8k tokens. Full re-read estimate: ~1.2M tokens. Saved ≈ 99.4%.',
    );
    expect(formatBill({ filesChanged: 0, modulesUpdated: 0, llmCalls: 0, tokensUsed: 0, fullRereadTokens: 0, savedPercent: 100 })).toContain(
      'LLM: 0 calls, ~0 tokens. Full re-read estimate: ~0 tokens. Saved ≈ 100.0%.',
    );
    expect(savedTokensThisRun(1000, 250)).toBe(750);
    expect(savedTokensThisRun(100, 250)).toBe(0);
  });
});

describe('sync pipeline: harvest, LLM, cache, assembly, bill', () => {
  it('init harvests free sources and batches only LLM-needed modules; secrets never reach the LLM', async () => {
    const { root, initFake } = await setupSyncFixture();
    const manifest = manifestOf(root);
    expect(initFake.calls).toBe(1);
    expect(initFake.requests).toHaveLength(1);
    const request = initFake.requests[0]!;
    const requested = parseRequestModules(request).map((m) => m.module).sort();
    expect(requested).toEqual(['src/billing', 'src/users']);

    const rawRequest = `${request.system}\n${request.user}`;
    expect(rawRequest).not.toContain('SUPER_SECRET_STRIPE_KEY_VALUE');
    expect(rawRequest).not.toContain('TOP_SECRET_ROOT_VALUE');
    expect(rawRequest).not.toContain('STRIPE_KEY');
    expect(request.schema).toMatchObject({ type: 'object' });

    expect(manifest.modules['src/auth']).toMatchObject({ source: 'harvest', explored: true, stale: false });
    expect(manifest.modules['src/billing']).toMatchObject({ source: 'llm', explored: true, stale: false });
    expect(manifest.modules['src/users']).toMatchObject({ source: 'llm', explored: true, stale: false });
    expect(manifest.modules['.']).toMatchObject({ source: 'harvest', explored: true });
    expect(manifest.modules['src/billing']!.symbols).toEqual(['charge', 'refund']);

    // Sensitive files: hash-tracked, never parsed.
    expect(manifest.files['src/billing/credentials.ts']).toMatchObject({ ifaceHash: null, module: 'src/billing' });
    expect(manifest.files['.env']).toMatchObject({ ifaceHash: null, module: '.' });
    expect(manifest.files['src/billing/credentials.ts']!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    const authSummary = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_auth.md'), 'utf8');
    expect(authSummary).toContain('## 模块 src/auth');
    expect(authSummary).toContain('- 职责：Handles user login and logout.');
    expect(authSummary).toContain('<!-- symbols: AuthError, login, logout -->');
    const project = fs.readFileSync(path.join(root, '.project-state', 'PROJECT.md'), 'utf8');
    expect(project).not.toContain('SUPER_SECRET_STRIPE_KEY_VALUE');
    expect(project).not.toContain('TOP_SECRET_ROOT_VALUE');
    expect(project).toContain('Fake summary for src/users');
    expect(manifest.stats).toMatchObject({ syncs: 0, llmCalls: 1, tokensUsed: 1200 });
  });

  it('no-change sync: zero LLM calls, zero rewrites of PROJECT/STATE/summaries, bill + stats consistent', async () => {
    const { root } = await setupSyncFixture();
    await sleep(30);
    const snapshot = {
      project: fileSnapshot(root, 'PROJECT.md'),
      state: fileSnapshot(root, 'STATE.md'),
      auth: fileSnapshot(root, 'modules/src_auth.md'),
      billing: fileSnapshot(root, 'modules/src_billing.md'),
      users: fileSnapshot(root, 'modules/src_users.md'),
    };
    const before = manifestOf(root);
    const full = fullRereadTokens(scanAllFiles(root, configFor(root))).tokens;
    const fake = new FakeLlm();

    const result = await syncProject({ cwd: root, llm: fake, env: cleanEnv(), now: () => new Date('2026-12-20T09:00:00.000Z') });

    expect(fake.calls).toBe(0);
    expect(result.llmCalls).toBe(0);
    expect(result.tokensUsed).toBe(0);
    expect(result.filesChanged).toBe(0);
    expect(result.modulesUpdated).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(result.projectUpdated).toBe(false);
    expect(result.stateUpdated).toBe(false);
    expect(result.bill).toEqual({
      filesChanged: 0,
      modulesUpdated: 0,
      llmCalls: 0,
      tokensUsed: 0,
      fullRereadTokens: full,
      savedPercent: 100,
    });
    expect(result.billText).toBe(
      `pstate sync: 0 files changed, 0 modules semantically updated,\nLLM: 0 calls, ~0 tokens. Full re-read estimate: ~${formatCompactTokens(full)} tokens. Saved ≈ 100.0%.`,
    );

    // Only manifest.json is rewritten (stats bookkeeping); everything else must be byte- and mtime-identical.
    expect(fileSnapshot(root, 'PROJECT.md')).toEqual(snapshot.project);
    expect(fileSnapshot(root, 'STATE.md')).toEqual(snapshot.state);
    expect(fileSnapshot(root, 'modules/src_auth.md')).toEqual(snapshot.auth);
    expect(fileSnapshot(root, 'modules/src_billing.md')).toEqual(snapshot.billing);
    expect(fileSnapshot(root, 'modules/src_users.md')).toEqual(snapshot.users);

    const after = manifestOf(root);
    expect(after.baseline).toEqual(before.baseline); // no new data => baseline timestamp stays honest
    expect(after.stats.syncs).toBe((before.stats.syncs ?? 0) + 1);
    expect(after.stats.llmCalls).toBe(before.stats.llmCalls);
    expect(after.stats.tokensUsed).toBe(before.stats.tokensUsed);
    expect(after.stats.tokensSavedEstimate).toBe(before.stats.tokensSavedEstimate + full);

    // A second no-op sync is idempotent apart from stats.
    const fake2 = new FakeLlm();
    const second = await syncProject({ cwd: root, llm: fake2, env: cleanEnv(), now: () => new Date('2026-12-20T09:01:00.000Z') });
    expect(fake2.calls).toBe(0);
    expect(second.llmCalls).toBe(0);
    expect(fileSnapshot(root, 'PROJECT.md')).toEqual(snapshot.project);
    expect(manifestOf(root).stats.syncs).toBe((before.stats.syncs ?? 0) + 2);
  });

  it('semantic edit rebuilds only the affected module; comment/body/sensitive edits stay zero-LLM', async () => {
    const { root } = await setupSyncFixture();
    await sleep(20);
    const authBefore = fileSnapshot(root, 'modules/src_auth.md');
    const usersBefore = fileSnapshot(root, 'modules/src_users.md');
    const stateBefore = manifestOf(root);

    // Non-semantic: implementation/comment changes in auth/login.ts and users/profile.ts, secret rotation.
    writeFile(root, 'src/auth/login.ts', [
      '/** Auth module: exports login, logout, AuthError. */',
      'export function login(username: string, password: string): boolean { const ok = Boolean(username && password); /* impl changed */ return ok; }',
      'export function logout(): void { /* no-op */ }',
      'export class AuthError extends Error {}',
      '',
    ].join('\n'));
    bumpAt(root, 'src/auth/login.ts');
    writeFile(root, 'src/users/profile.ts', [
      'export function getProfile(id: string): string { const value = id; return value; }',
      'export function updateProfile(id: string, name: string): void { void id; void name; }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/users/profile.ts');
    writeFile(root, 'src/billing/credentials.ts', 'export const STRIPE_KEY = "ROTATED_SECRET_VALUE_SHOULD_NOT_LEAK";\n');
    bumpAt(root, 'src/billing/credentials.ts');
    // Semantic: exported signature changes in billing/charge.ts.
    writeFile(root, 'src/billing/charge.ts', [
      'export function charge(amount: number, currency: string): string { return currency + amount; }',
      'export function refund(id: string): boolean { return Boolean(id); }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/billing/charge.ts');

    const fake = new FakeLlm({ tokensPerCall: 2500 });
    const result = await syncProject({ cwd: root, llm: fake, env: cleanEnv(), now: () => new Date('2026-12-20T09:05:00.000Z') });

    expect(fake.calls).toBe(1);
    expect(result.llmCalls).toBe(1);
    expect(result.tokensUsed).toBe(2500);
    expect(result.filesChanged).toBe(4);
    expect(result.modulesUpdated).toBe(1);
    expect(result.dirtyModules).toEqual(['src/billing']);
    expect(result.changedPaths).toEqual(['src/auth/login.ts', 'src/billing/charge.ts', 'src/billing/credentials.ts', 'src/users/profile.ts']);
    expect(result.warnings).toEqual([]);

    // Only billing was sent to the LLM, and the rotated secret was never included.
    const req = fake.requests[0]!;
    expect(parseRequestModules(req).map((m) => m.module)).toEqual(['src/billing']);
    expect(req.user).toContain('charge(amount: number, currency: string): string');
    expect(req.user).not.toContain('ROTATED_SECRET_VALUE_SHOULD_NOT_LEAK');
    expect(req.user).not.toContain('STRIPE_KEY');
    expect(req.user).not.toContain('AuthError');
    expect(req.user).not.toContain('getProfile');

    // Summaries: auth/users untouched; billing rebuilt with new signature and summary.
    expect(fileSnapshot(root, 'modules/src_auth.md')).toEqual(authBefore);
    expect(fileSnapshot(root, 'modules/src_users.md')).toEqual(usersBefore);
    const billingSummary = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_billing.md'), 'utf8');
    expect(billingSummary).toContain('Fake summary for src/billing');
    expect(billingSummary).toContain('<!-- symbols: charge, refund -->');

    const after = manifestOf(root);
    expect(after.modules['src/billing']).toMatchObject({ source: 'llm', stale: false, explored: true, symbols: ['charge', 'refund'] });
    expect(after.modules['src/billing']!.inputHash).not.toBe(stateBefore.modules['src/billing']!.inputHash);
    expect(after.files['src/billing/charge.ts']!.ifaceHash).not.toBe(stateBefore.files['src/billing/charge.ts']!.ifaceHash);
    expect(after.files['src/auth/login.ts']!.ifaceHash).toBe(stateBefore.files['src/auth/login.ts']!.ifaceHash);
    expect(after.files['src/auth/login.ts']!.contentHash).not.toBe(stateBefore.files['src/auth/login.ts']!.contentHash);
    expect(after.files['src/billing/credentials.ts']!.contentHash).not.toBe(stateBefore.files['src/billing/credentials.ts']!.contentHash);
    expect(after.files['src/billing/credentials.ts']!.ifaceHash).toBeNull();
    expect(after.baseline.capturedAt).toBe('2026-12-20T09:05:00.000Z');
    expect(after.stats.syncs).toBe(1);
    expect(after.stats.llmCalls).toBe(2);
    expect(after.stats.tokensUsed).toBe(1200 + 2500);
    expect(after.stats.tokensSavedEstimate).toBe(
      stateBefore.stats.tokensSavedEstimate + Math.max(0, result.bill.fullRereadTokens - 2500),
    );

    const full = fullRereadTokens(scanAllFiles(root, configFor(root))).tokens;
    expect(result.bill.fullRereadTokens).toBe(full);
    expect(result.bill.savedPercent).toBeCloseTo(computeSavedPercent(full, 2500), 5);
    expect(result.billText).toBe(formatBill(result.bill));
    expect(result.projectUpdated).toBe(true);
    expect(result.stateUpdated).toBe(true);

    const project = fs.readFileSync(path.join(root, '.project-state', 'PROJECT.md'), 'utf8');
    expect(project).toContain('Fake summary for src/billing');
    expect(project).toContain('基线：工作区快照');
    const state = fs.readFileSync(path.join(root, '.project-state', 'STATE.md'), 'utf8');
    expect(state).toContain('新鲜度：覆盖到 工作区快照（刚刚）；此后 0 个文件变化，其中 0 个涉及当前任务模块。');

    // Third sync after edits: still zero calls/no rewrites.
    await sleep(20);
    const projectSnap = fileSnapshot(root, 'PROJECT.md');
    const fake3 = new FakeLlm();
    const noop = await syncProject({ cwd: root, llm: fake3, env: cleanEnv(), now: () => new Date('2026-12-20T09:06:00.000Z') });
    expect(fake3.calls).toBe(0);
    expect(noop.llmCalls).toBe(0);
    expect(noop.filesChanged).toBe(0);
    expect(fileSnapshot(root, 'PROJECT.md')).toEqual(projectSnap);
  });

  it('reuses a cached summary when inputHash matches (zero LLM calls)', async () => {
    const { root } = await setupSyncFixture();
    const manifest = manifestOf(root);
    const config = configFor(root);
    const paths = statePaths(root, config);
    const relPaths = Object.keys(manifest.files).filter((rel) => manifest.files[rel]!.module === 'src/billing');
    const material = buildModuleMaterial(root, config, 'src/billing', loadModuleInputs(root, config, 'src/billing', relPaths));
    expect(material.inputHash).toBe(manifest.modules['src/billing']!.inputHash);
    const existingSummary = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_billing.md'), 'utf8');
    const fake = new FakeLlm();

    const result = await generateSummaries({
      paths,
      config,
      materials: [material],
      existingModules: manifest.modules,
      llm: fake,
      now: new Date('2026-12-20T09:10:00.000Z'),
    });

    expect(fake.calls).toBe(0);
    expect(result.llmCalls).toBe(0);
    expect(result.tokensUsed).toBe(0);
    expect(result.generated['src/billing']).toMatchObject({ action: 'cached', source: 'llm', stale: false });
    expect(result.generated['src/billing']!.summaryText).toBe(existingSummary);
    expect(result.generated['src/billing']!.updatedAt).toBe(manifest.modules['src/billing']!.updatedAt);
  });

  it('self-heals a missing cached summary file with a single-module rebuild', async () => {
    const { root } = await setupSyncFixture();
    const summaryPath = path.join(root, '.project-state', 'modules', 'src_billing.md');
    fs.rmSync(summaryPath);
    const fake = new FakeLlm({ tokensPerCall: 800 });
    const result = await syncProject({ cwd: root, llm: fake, env: cleanEnv(), now: () => new Date('2026-12-20T09:11:00.000Z') });
    expect(result.filesChanged).toBe(0);
    expect(result.modulesUpdated).toBe(1);
    expect(result.dirtyReasons['src/billing']).toEqual([{ file: 'modules/src_billing.md', kind: 'summary-missing' }]);
    expect(fake.calls).toBe(1);
    expect(parseRequestModules(fake.requests[0]!)).toHaveLength(1);
    expect(fs.existsSync(summaryPath)).toBe(true);
    expect(fs.readFileSync(summaryPath, 'utf8')).toContain('Fake summary for src/billing');
    expect(result.billText).toContain('0 files changed, 1 modules semantically updated');
  });

  it('falls back to skeleton placeholders when the LLM request fails or returns invalid JSON, without blocking', async () => {
    const { root } = await setupSyncFixture();
    writeFile(root, 'src/billing/charge.ts', [
      'export function charge(amount: number, currency: string): string { return currency + amount; }',
      'export function refund(id: string): boolean { return Boolean(id); }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/billing/charge.ts');

    const failing = new FakeLlm({ throwOnCall: 1 });
    const failed = await syncProject({ cwd: root, llm: failing, env: cleanEnv(), now: () => new Date('2026-12-20T09:20:00.000Z') });
    expect(failing.calls).toBe(1);
    expect(failed.llmCalls).toBe(1);
    expect(failed.tokensUsed).toBe(0);
    expect(failed.warnings.join('\n')).toContain('LLM 调用失败');
    expect(failed.warnings.join('\n')).toContain('骨架占位');
    expect(failed.warnings.join('\n')).toContain('pstate sync');
    let manifest = manifestOf(root);
    expect(manifest.modules['src/billing']).toMatchObject({ source: 'skeleton', explored: false, stale: false, symbols: ['charge', 'refund'] });
    const skeletonSummary = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_billing.md'), 'utf8');
    expect(skeletonSummary).toContain('待补充');
    expect(skeletonSummary).toContain('<!-- symbols: charge, refund -->');
    expect(manifest.stats.llmCalls).toBe(2);
    expect(manifest.stats.tokensUsed).toBe(1200);
    expect(failed.billText).toContain('LLM: 1 call, ~0 tokens.');

    // A no-change sync must not silently retry: still zero calls.
    const idle = new FakeLlm();
    const noop = await syncProject({ cwd: root, llm: idle, env: cleanEnv(), now: () => new Date('2026-12-20T09:21:00.000Z') });
    expect(idle.calls).toBe(0);
    expect(noop.llmCalls).toBe(0);

    // Invalid JSON: token usage is still accounted, fallback still applies.
    writeFile(root, 'src/users/profile.ts', [
      'export function getProfile(id: string): string { return id; }',
      'export function updateProfile(id: string, name: string, force: boolean): void { void force; }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/users/profile.ts');
    const invalid = new FakeLlm({ invalidJsonOnCall: 1, tokensPerCall: 900 });
    const malformed = await syncProject({ cwd: root, llm: invalid, env: cleanEnv(), now: () => new Date('2026-12-20T09:22:00.000Z') });
    expect(malformed.llmCalls).toBe(1);
    expect(malformed.tokensUsed).toBe(900);
    expect(malformed.warnings.join('\n')).toContain('不符合结构化模板');
    manifest = manifestOf(root);
    expect(manifest.modules['src/users']).toMatchObject({ source: 'skeleton', explored: false });
    expect(manifest.stats.tokensUsed).toBe(1200 + 900);
    expect(fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_users.md'), 'utf8')).toContain('待补充');
  });

  it('marks a summary stale when the LLM claims a symbol missing from the skeleton', async () => {
    const { root } = await setupSyncFixture();
    writeFile(root, 'src/users/profile.ts', [
      'export function getProfile(id: string): string { return id; }',
      'export function updateProfile(id: string, name: string, force: boolean): void { void force; }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/users/profile.ts');
    const fake = new FakeLlm({
      tokensPerCall: 500,
      onRequest: (_req, _call, modules) =>
        modules.map((m) => (m.module === 'src/users' ? { symbols: [...m.symbols, 'ghostSymbol'], responsibility: 'Fake users summary' } : {})),
    });
    const result = await syncProject({ cwd: root, llm: fake, env: cleanEnv(), now: () => new Date('2026-12-20T09:30:00.000Z') });
    expect(result.warnings.join('\n')).toContain('ghostSymbol');
    expect(result.warnings.join('\n')).toContain('stale');
    const manifest = manifestOf(root);
    expect(manifest.modules['src/users']).toMatchObject({ source: 'llm', stale: true });
    expect(manifest.modules['src/users']!.symbols).toEqual(['getProfile', 'updateProfile']);
    const summary = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_users.md'), 'utf8');
    expect(summary).toContain('ghostSymbol');
    expect(fs.readFileSync(path.join(root, '.project-state', 'PROJECT.md'), 'utf8')).toContain('stale');
  });

  it('--no-llm flow: harvest still updates, LLM-needed modules get skeleton placeholders, zero calls', async () => {
    const { root } = await setupSyncFixture();
    writeFile(root, 'src/auth/login.ts', [
      '/** Auth module: exports login, logout, AuthError. */',
      'export function login(username: string, password: string, remember: boolean): boolean { return Boolean(username && password && remember); }',
      'export function logout(): void {}',
      'export class AuthError extends Error {}',
      '',
    ].join('\n'));
    bumpAt(root, 'src/auth/login.ts');
    writeFile(root, 'src/billing/charge.ts', [
      'export function charge(amount: number, currency: string): string { return currency + amount; }',
      'export function refund(id: string): boolean { return Boolean(id); }',
      '',
    ].join('\n'));
    bumpAt(root, 'src/billing/charge.ts');

    const fake = new FakeLlm();
    const result = await syncProject({ cwd: root, noLlm: true, llm: fake, env: cleanEnv(), now: () => new Date('2026-12-20T09:40:00.000Z') });
    expect(fake.calls).toBe(0);
    expect(result.llmCalls).toBe(0);
    expect(result.tokensUsed).toBe(0);
    expect(result.modulesUpdated).toBe(2);
    expect(result.warnings.join('\n')).toContain('--no-llm');
    let manifest = manifestOf(root);
    expect(manifest.modules['src/auth']).toMatchObject({ source: 'harvest', explored: true, stale: false });
    expect(manifest.modules['src/billing']).toMatchObject({ source: 'skeleton', explored: false });
    const harvestedAuth = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_auth.md'), 'utf8');
    expect(harvestedAuth).toContain('- 对外接口：AuthError, login, logout');
    expect(harvestedAuth).toContain('<!-- symbols: AuthError, login, logout -->');
    expect(fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_billing.md'), 'utf8')).toContain('待补充');

    // Provide free documentation for billing: next sync harvests it without any LLM.
    writeFile(root, 'src/billing/README.md', '# Billing\n\nCharge and refund customers. Exports charge and refund with currency support.\n');
    const fake2 = new FakeLlm();
    const second = await syncProject({ cwd: root, noLlm: true, llm: fake2, env: cleanEnv(), now: () => new Date('2026-12-20T09:41:00.000Z') });
    expect(fake2.calls).toBe(0);
    expect(second.modulesUpdated).toBe(1);
    manifest = manifestOf(root);
    expect(manifest.modules['src/billing']).toMatchObject({ source: 'harvest', explored: true, stale: false });
    const billingSummary = fs.readFileSync(path.join(root, '.project-state', 'modules', 'src_billing.md'), 'utf8');
    expect(billingSummary).toContain('- 职责：Charge and refund customers.');
    expect(billingSummary).not.toContain('待补充');
  });
});

describe('LLM batch packing', () => {
  it('packs many modules into bounded batches using first-fit decreasing', async () => {
    const project = tempProject('pstate-pack-');
    const root = project.root;
    const files: Record<string, string> = { 'package.json': JSON.stringify({ name: 'pack-fixture' }) };
    const fnLines = (n: number, extra: boolean) =>
      Array.from({ length: n }, (_, i) =>
        `export function feature${i}${i === 0 && extra ? 'V2' : ''}(alpha${i}: string, beta${i}: number, gamma${i}: boolean): string { return alpha${i} + String(beta${i}) + String(gamma${i}); }`,
      ).join('\n') + '\n';
    for (let i = 1; i <= 8; i += 1) files[`src/mod${i}/index.ts`] = fnLines(12, false);
    writeFiles(root, files);
    await initProject({ cwd: root, goal: 'G', current: 'C', done: 'npm test', noLlm: true, maxModules: 20, env: cleanEnv(), now: FIXED_NOW });

    for (let i = 1; i <= 8; i += 1) {
      writeFile(root, `src/mod${i}/index.ts`, fnLines(12, true));
      bumpAt(root, `src/mod${i}/index.ts`);
    }
    const config = configFor(root);
    config.llm.maxInputTokens = 1000;
    const fake = new FakeLlm({ tokensPerCall: 777 });
    const result = await syncProject({ cwd: root, llm: fake, env: cleanEnv(), config, now: () => new Date('2026-12-20T09:50:00.000Z') });

    expect(result.modulesUpdated).toBe(8);
    expect(fake.calls).toBeGreaterThanOrEqual(2);
    expect(fake.calls).toBeLessThanOrEqual(8);
    expect(result.llmCalls).toBe(fake.calls);
    expect(result.tokensUsed).toBe(fake.calls * 777);
    const seen: string[] = [];
    for (const request of fake.requests) {
      expect(estimatePromptTokens(request.system, request.user)).toBeLessThanOrEqual(1000);
      const modules = parseRequestModules(request);
      expect(modules.length).toBeGreaterThanOrEqual(1);
      for (const m of modules) seen.push(m.module);
    }
    expect(seen.sort()).toEqual(Array.from({ length: 8 }, (_, i) => `src/mod${i + 1}`).sort());
    const manifest = manifestOf(root);
    for (let i = 1; i <= 8; i += 1) {
      expect(manifest.modules[`src/mod${i}`]).toMatchObject({ source: 'llm', explored: true, stale: false });
      expect(manifest.modules[`src/mod${i}`]!.symbols).toContain('feature0V2');
    }
    expect(manifest.stats.llmCalls).toBe(fake.calls);
    expect(manifest.stats.tokensUsed).toBe(fake.calls * 777);
  });

  it('truncates an oversized module skeleton so the single request stays within maxInputTokens', async () => {
    const project = tempProject('pstate-pack-big-');
    const root = project.root;
    const manyFns = (n: number) =>
      Array.from({ length: n }, (_, i) => `export function hugeFeature${i}(alpha${i}: string, beta${i}: number): string { return alpha${i} + beta${i}; }`).join('\n') + '\n';
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'big-fixture' }),
      'src/huge/index.ts': manyFns(150),
    });
    await initProject({ cwd: root, goal: 'G', current: 'C', done: 'npm test', noLlm: true, env: cleanEnv(), now: FIXED_NOW });
    writeFile(root, 'src/huge/index.ts', `${manyFns(150)}\nexport function tinyExtra(x: number): number { return x; }\n`);
    bumpAt(root, 'src/huge/index.ts');
    const config = configFor(root);
    config.llm.maxInputTokens = 700;
    const fake = new FakeLlm({ tokensPerCall: 300 });
    const result = await syncProject({ cwd: root, llm: fake, env: cleanEnv(), config, now: () => new Date('2026-12-20T09:55:00.000Z') });
    expect(fake.calls).toBe(1);
    expect(result.modulesUpdated).toBe(1);
    const request = fake.requests[0]!;
    expect(estimatePromptTokens(request.system, request.user)).toBeLessThanOrEqual(700);
    expect(request.user).toContain('truncated');
    expect(request.user).toContain('hugeFeature');
    expect(manifestOf(root).modules['src/huge']).toMatchObject({ source: 'llm' });
  });
});

describe('manifest rewrite sanity', () => {
  it('readManifest rejects corrupt manifests with an actionable hint', () => {
    const project = tempProject();
    const config = configFor(project.root);
    const paths = statePaths(project.root, config);
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.writeFileSync(paths.manifest, '{not json');
    expect(() => readManifest(paths)).toThrow(/Cannot parse manifest/);
    fs.writeFileSync(paths.manifest, JSON.stringify({ version: 2 }));
    expect(() => readManifest(paths)).toThrow(/Invalid manifest/);
    // writeManifest keeps keys sorted for deterministic diffs.
    writeManifest(paths, {
      ...JSON.parse(JSON.stringify({ version: 1, baseline: { commit: null, workspaceHash: null, capturedAt: 'x' }, files: {}, modules: {}, task: { current: null, next: null }, stats: { syncs: 0, llmCalls: 0, tokensUsed: 0, tokensSavedEstimate: 0 } })),
      files: { b: { size: 1, mtime: 1, contentHash: 'h', ifaceHash: null, module: '.' }, a: { size: 1, mtime: 1, contentHash: 'h', ifaceHash: null, module: '.' } },
    });
    const keys = Object.keys(JSON.parse(fs.readFileSync(paths.manifest, 'utf8')).files);
    expect(keys).toEqual(['a', 'b']);
  });
});
