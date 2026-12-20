import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/core/init.js';
import { summarizeProject, readCheckpointProject } from '../src/core/summarize.js';
import { syncProject } from '../src/core/sync.js';
import {
  FakeLlm,
  cleanEnv,
  commitAll,
  headOf,
  initGit,
  makeTempProject,
  manifestOf,
  parseRequestModules,
  writeFile,
  writeFiles,
} from './helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempProject(prefix = 'pstate-summarize-') {
  const project = makeTempProject(prefix);
  cleanup.push(project.cleanup);
  return project;
}

const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, '.project-state', ...rel.split('/')), 'utf8');

function historyNames(root: string): string[] {
  const dir = path.join(root, '.project-state', 'history');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function sequentialFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'summarize-fixture', version: '1.0.0', description: 'Checkpoint fixture' }, null, 2),
    'README.md': '# Summarize fixture\n\nCheckpoint fixture readme.\n',
    'src/auth/README.md': '# Auth\n\nHandles login and logout. Exports login and logout.\n',
    'src/auth/login.ts': 'export function login(user: string, pass: string): boolean { return Boolean(user && pass); }\nexport function logout(): void {}\n',
    'src/plain/util.ts': 'export function util(x: number): number { return x + 1; }\n',
  };
}

async function initSequential(root: string, fake: FakeLlm, now: Date, maxModules = 20) {
  return initProject({
    cwd: root,
    goal: 'Keep a handoff-ready checkpoint',
    current: 'Finish auth login',
    done: 'npm test',
    maxModules,
    llm: fake,
    env: cleanEnv(),
    now: () => now,
  });
}

describe('summarize: archive, AI incremental update, clear tasks, reset baseline', () => {
  it('archives the pre-checkpoint snapshot, updates summaries before reset, clears confirmed next step, and leaves an empty increment for sync', async () => {
    const project = tempProject();
    const root = project.root;
    initGit(root);
    writeFiles(root, sequentialFiles());
    const head = commitAll(root, 'initial');

    const initFake = new FakeLlm({ tokensPerCall: 900 });
    await initSequential(root, initFake, new Date('2026-12-20T08:00:00.000Z'));
    expect(initFake.calls).toBe(1); // src/plain via LLM; src/auth + root via harvest

    // Checkpoint 1 (no changes): set a next step through the mechanical path.
    const setNext = await summarizeProject({
      cwd: root,
      noAi: true,
      llm: new FakeLlm(),
      newNext: '修复 auth 登录失败测试',
      now: () => new Date('2026-12-20T08:10:00.000Z'),
      env: cleanEnv(),
    });
    expect(setNext.llmCalls).toBe(0);
    expect(historyNames(root)).toHaveLength(1);
    expect(manifestOf(root).task.next).toBe('修复 auth 登录失败测试');

    const beforeSecond = manifestOf(root);
    const projectBefore = read(root, 'PROJECT.md');
    const stateBefore = read(root, 'STATE.md');
    const authSummaryBefore = read(root, 'modules/src_auth.md');
    const plainSummaryBefore = read(root, 'modules/src_plain.md');

    // Uncommitted work: harvest-covered auth signature change + LLM-needed plain signature change.
    writeFile(root, 'src/auth/login.ts', 'export function login(user: string, pass: string, remember: boolean): boolean { return Boolean(user && pass && remember); }\nexport function logout(): void {}\n');
    writeFile(root, 'src/plain/util.ts', 'export function util(x: number, offset: number): number { return x + offset; }\n');
    const fake = new FakeLlm({ tokensPerCall: 1500 });
    const now2 = new Date('2026-12-20T09:00:00.000Z');
    const result = await summarizeProject({ cwd: root, clearNext: true, llm: fake, env: cleanEnv(), now: () => now2 });

    expect(result.llmCalls).toBe(1);
    expect(result.tokensUsed).toBe(1500);
    expect(fake.calls).toBe(1);
    expect(parseRequestModules(fake.requests[0]!).map((m) => m.module)).toEqual(['src/plain']);
    expect(result.warnings).toEqual([]);
    expect(result.cleared).toEqual(['next']);
    expect(result.staleModules).toEqual([]);
    expect(result.baselineCommit).toBe(head);
    expect(result.baselineCapturedAt).toBe(now2.toISOString());
    expect(result.previousBaselineCommit).toBe(head);
    expect(result.checkpoint).toMatch(/^20261220T090000000Z-[0-9a-f]{7}$/);
    expect(result.historyRelPath).toBe(`.project-state/history/${result.checkpoint}`);

    // Archive is the state BEFORE this checkpoint's updates and task clearing.
    const archiveDir = result.historyDir;
    expect(fs.existsSync(archiveDir)).toBe(true);
    expect(fs.readdirSync(archiveDir).sort()).toEqual(['PROJECT.md', 'STATE.md', 'manifest.json', 'meta.json']);
    const archivedState = fs.readFileSync(path.join(archiveDir, 'STATE.md'), 'utf8');
    expect(archivedState).toBe(stateBefore);
    expect(archivedState).toContain('修复 auth 登录失败测试');
    expect(readCheckpointProject(archiveDir)).toBe(projectBefore);
    const archivedManifest = JSON.parse(fs.readFileSync(path.join(archiveDir, 'manifest.json'), 'utf8'));
    expect(archivedManifest.baseline.capturedAt).toBe('2026-12-20T08:10:00.000Z');
    expect(archivedManifest.task.next).toBe('修复 auth 登录失败测试');
    const meta = JSON.parse(fs.readFileSync(path.join(archiveDir, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ historyVersion: 1, checkpoint: result.checkpoint, archivedAt: now2.toISOString() });
    expect(meta.task.next).toBe('修复 auth 登录失败测试');

    // Earlier checkpoint untouched (history is append-only).
    const names = historyNames(root);
    expect(names).toHaveLength(2);
    expect(names).toContain(result.checkpoint);
    const older = names.find((n) => n !== result.checkpoint)!;
    expect(fs.existsSync(path.join(root, '.project-state', 'history', older, 'PROJECT.md'))).toBe(true);

    // Post-checkpoint state.
    const manifest = manifestOf(root);
    expect(manifest.baseline).toMatchObject({ commit: head, capturedAt: now2.toISOString() });
    expect(manifest.baseline.workspaceHash).not.toBe(beforeSecond.baseline.workspaceHash);
    expect(manifest.task).toEqual({ current: 'Finish auth login', next: null });
    expect(manifest.stats.syncs).toBe(0); // summarize is not a sync
    expect(manifest.stats.llmCalls).toBe(2);
    expect(manifest.stats.tokensUsed).toBe(900 + 1500);
    expect(manifest.modules['src/plain']).toMatchObject({ source: 'llm', stale: false, explored: true });
    expect(manifest.modules['src/plain']!.inputHash).not.toBe(beforeSecond.modules['src/plain']!.inputHash);
    expect(manifest.modules['src/plain']!.updatedAt).toBe(now2.toISOString());
    expect(manifest.modules['src/auth']).toMatchObject({ source: 'harvest', stale: false });
    expect(manifest.modules['src/auth']!.inputHash).not.toBe(beforeSecond.modules['src/auth']!.inputHash);
    expect(manifest.modules['src/auth']!.updatedAt).toBe(now2.toISOString());
    expect(read(root, 'modules/src_plain.md')).toContain('Fake summary for src/plain');
    // Harvest summary lists symbols only, so the auth text can stay identical while its inputHash/updatedAt change.
    expect(authSummaryBefore).toContain('<!-- symbols: login, logout -->');
    expect(read(root, 'modules/src_auth.md')).toContain('<!-- symbols: login, logout -->');
    expect(read(root, 'modules/src_plain.md')).toBe(plainSummaryBefore); // mock summary text is symbol-based; cache key/updatedAt changed above
    expect(manifest.modules['src/plain']!.updatedAt).toBe(now2.toISOString());

    const stateAfter = read(root, 'STATE.md');
    expect(stateAfter).toContain('新鲜度：覆盖到 commit ' + head.slice(0, 7) + '（刚刚）；此后 0 个文件变化，其中 0 个涉及当前任务模块。');
    expect(stateAfter).toContain('## 下一步\n<!-- pstate:next:start -->\n（无）\n<!-- pstate:next:end -->');
    expect(stateAfter).toContain('Finish auth login');
    expect(stateAfter).toContain('npm test');
    expect(read(root, 'PROJECT.md')).toContain('Keep a handoff-ready checkpoint');
    expect(read(root, 'PROJECT.md')).toContain('Fake summary for src/plain');

    // "summarize 后 sync 从空增量开始": immediate sync sees nothing and calls no LLM.
    const projectSnap = read(root, 'PROJECT.md');
    const stateSnap = read(root, 'STATE.md');
    const fakeAfter = new FakeLlm();
    const after = await syncProject({ cwd: root, llm: fakeAfter, env: cleanEnv(), now: () => new Date('2026-12-20T09:05:00.000Z') });
    expect(fakeAfter.calls).toBe(0);
    expect(after.llmCalls).toBe(0);
    expect(after.filesChanged).toBe(0);
    expect(after.modulesUpdated).toBe(0);
    expect(read(root, 'PROJECT.md')).toBe(projectSnap);
    expect(read(root, 'STATE.md')).toBe(stateSnap);
    const finalManifest = manifestOf(root);
    expect(finalManifest.baseline.capturedAt).toBe(now2.toISOString());
    expect(finalManifest.stats.syncs).toBe(1);
    expect(finalManifest.stats.llmCalls).toBe(2); // init + summarize; the no-change sync adds 0
    expect(historyNames(root)).toHaveLength(2);
  }, 30_000);

  it('uses a collision suffix when two checkpoints share the same timestamp, never deleting earlier ones', async () => {
    const project = tempProject('pstate-summarize-collision-');
    const root = project.root;
    writeFiles(root, sequentialFiles());
    await initSequential(root, new FakeLlm({ tokensPerCall: 500 }), new Date('2026-12-20T08:00:00.000Z'));
    const fixed = () => new Date('2026-12-20T10:00:00.000Z');
    const first = await summarizeProject({ cwd: root, noAi: true, llm: new FakeLlm(), now: fixed, env: cleanEnv() });
    const firstProject = readCheckpointProject(first.historyDir);
    const second = await summarizeProject({ cwd: root, noAi: true, llm: new FakeLlm(), now: fixed, env: cleanEnv() });
    expect(first.checkpoint).toMatch(/-(?:nogit|[0-9a-f]{7})$/);
    expect(second.checkpoint).toBe(`${first.checkpoint}-2`);
    expect(second.historyRelPath).not.toBe(first.historyRelPath);
    expect(historyNames(root)).toEqual([first.checkpoint, second.checkpoint].sort());
    expect(readCheckpointProject(first.historyDir)).toBe(firstProject);
  });
});

describe('summarize --no-ai', () => {
  it('is purely mechanical: zero LLM calls, baseline reset, summaries flagged stale, new module gets placeholder, sync afterwards sees an empty increment', async () => {
    const project = tempProject('pstate-summarize-noai-');
    const root = project.root;
    initGit(root);
    writeFiles(root, sequentialFiles());
    const head = commitAll(root, 'initial');
    const initFake = new FakeLlm({ tokensPerCall: 900 });
    await initSequential(root, initFake, new Date('2026-12-20T08:00:00.000Z'));
    const before = manifestOf(root);
    const authSummaryBefore = read(root, 'modules/src_auth.md');
    const plainSummaryBefore = read(root, 'modules/src_plain.md');

    // Semantic edits without committing + a new module + deleted plain file.
    writeFile(root, 'src/auth/login.ts', 'export function login(user: string, pass: string, remember: boolean): boolean { return Boolean(user && pass && remember); }\nexport function logout(): void {}\n');
    writeFile(root, 'src/plain/util.ts', 'export function util(x: number, offset: number): number { return x + offset; }\n');
    writeFile(root, 'src/fresh/new.ts', 'export function freshThing(id: string): string { return id; }\n');

    const fake = new FakeLlm();
    const now2 = new Date('2026-12-20T09:30:00.000Z');
    const result = await summarizeProject({ cwd: root, noAi: true, llm: fake, env: cleanEnv(), now: () => now2 });

    expect(fake.calls).toBe(0);
    expect(result.llmCalls).toBe(0);
    expect(result.tokensUsed).toBe(0);
    expect(result.warnings).toEqual([]);
    expect(result.staleModules).toEqual(['src/auth', 'src/plain']);
    expect(result.baselineCommit).toBe(head);
    expect(result.baselineCapturedAt).toBe(now2.toISOString());
    expect(fs.existsSync(result.historyDir)).toBe(true);

    const manifest = manifestOf(root);
    expect(manifest.baseline).toMatchObject({ commit: head, capturedAt: now2.toISOString() });
    expect(manifest.baseline.workspaceHash).not.toBe(before.baseline.workspaceHash);
    expect(manifest.stats.syncs).toBe(0);
    expect(manifest.stats.llmCalls).toBe(1); // unchanged: only the initial init call
    expect(manifest.stats.tokensUsed).toBe(900);

    // Old summaries untouched, inputHash intentionally left at the old value, stale=true.
    expect(read(root, 'modules/src_auth.md')).toBe(authSummaryBefore);
    expect(read(root, 'modules/src_plain.md')).toBe(plainSummaryBefore);
    expect(manifest.modules['src/auth']!.stale).toBe(true);
    expect(manifest.modules['src/plain']!.stale).toBe(true);
    expect(manifest.modules['src/auth']!.inputHash).toBe(before.modules['src/auth']!.inputHash);
    expect(manifest.modules['src/plain']!.inputHash).toBe(before.modules['src/plain']!.inputHash);
    expect(manifest.files['src/auth/login.ts']!.ifaceHash).not.toBe(before.files['src/auth/login.ts']!.ifaceHash);

    // New module is registered mechanically as a placeholder (no LLM involved).
    expect(manifest.modules['src/fresh']).toMatchObject({ source: 'placeholder', explored: false, stale: false, symbols: ['freshThing'] });
    const freshSummary = read(root, manifest.modules['src/fresh']!.summaryFile);
    expect(freshSummary).toContain('未探索，约 1 文件');
    expect(read(root, 'PROJECT.md')).toContain('stale');

    // No-change sync right after: empty increment, zero LLM, stale flags stay (not silently cleared).
    const fakeAfter = new FakeLlm();
    const after = await syncProject({ cwd: root, llm: fakeAfter, env: cleanEnv(), now: () => new Date('2026-12-20T09:40:00.000Z') });
    expect(fakeAfter.calls).toBe(0);
    expect(after.llmCalls).toBe(0);
    expect(after.filesChanged).toBe(0);
    expect(after.modulesUpdated).toBe(0);
    const finalManifest = manifestOf(root);
    expect(finalManifest.baseline.capturedAt).toBe(now2.toISOString());
    expect(finalManifest.modules['src/auth']!.stale).toBe(true);
    expect(finalManifest.modules['src/plain']!.stale).toBe(true);
    expect(finalManifest.stats.syncs).toBe(1);
    expect(finalManifest.stats.llmCalls).toBe(1);
  });

  it('handles removed modules and placeholder updates mechanically', async () => {
    const project = tempProject('pstate-summarize-remove-');
    const root = project.root;
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'remove-fixture' }),
      'src/auth/login.ts': 'export function login(user: string): boolean { return Boolean(user); }\n',
      'src/temp/old.ts': 'export function oldThing(x: number): number { return x; }\n',
      'src/temp/extra.ts': 'export function extraThing(x: number): number { return x; }\n',
    };
    writeFiles(root, files);
    // maxModules=1 + fallback ordering by file count => src/temp gets sampled; auth + root remain placeholders.
    await initProject({ cwd: root, goal: 'G', current: 'C', done: 'D', maxModules: 1, noLlm: true, env: cleanEnv(), now: () => new Date('2026-12-20T08:00:00.000Z') });
    let manifest = manifestOf(root);
    expect(manifest.modules['src/auth']).toMatchObject({ source: 'placeholder' });
    expect(manifest.modules['src/temp']).toMatchObject({ source: 'skeleton' });

    fs.rmSync(path.join(root, 'src', 'temp'), { recursive: true, force: true });
    writeFile(root, 'src/auth/session.ts', 'export function createSession(id: string): string { return id; }\n');
    const result = await summarizeProject({ cwd: root, noAi: true, llm: new FakeLlm(), env: cleanEnv(), now: () => new Date('2026-12-20T09:00:00.000Z') });
    expect(result.staleModules).toEqual([]);
    manifest = manifestOf(root);
    expect(manifest.modules['src/temp']).toBeUndefined();
    expect(fs.existsSync(path.join(root, '.project-state', 'modules', 'src_temp.md'))).toBe(false);
    expect(manifest.modules['src/auth']).toMatchObject({ source: 'placeholder', stale: false, explored: false, symbols: ['createSession', 'login'] });
    expect(read(root, 'modules/src_auth.md')).toContain('未探索，约 2 文件');
    expect(read(root, 'PROJECT.md')).not.toContain('src/temp');
    const syncAfter = await syncProject({ cwd: root, llm: new FakeLlm(), env: cleanEnv(), now: () => new Date('2026-12-20T09:05:00.000Z') });
    expect(syncAfter.filesChanged).toBe(0);
    expect(syncAfter.modulesUpdated).toBe(0);
  });
});
