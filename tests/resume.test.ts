import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/core/init.js';
import { rankModulesForTask, buildResume, extractTaskKeywords, isTestPath } from '../src/core/resume.js';
import { summarizeProject } from '../src/core/summarize.js';
import { cleanEnv, commitAll, configFor, initGit, makeTempProject, manifestOf, writeFile, writeFiles } from './helpers.js';
import type { Manifest } from '../src/core/types.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempProject(prefix = 'pstate-resume-') {
  const project = makeTempProject(prefix);
  cleanup.push(project.cleanup);
  return project;
}

const INIT_NOW = new Date('2026-12-20T07:00:00.000Z');
const CHECKPOINT_NOW = new Date('2026-12-20T08:00:00.000Z');
const RESUME_NOW = new Date('2026-12-21T08:00:00.000Z');

function resumeFixtureFiles(): Record<string, string> {
  return {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'resume-fixture', version: '1.0.0', description: 'Resume fixture app', main: 'src/auth/login.ts' }, null, 2),
    'README.md': '# Resume fixture\n\nA small login app used to test handoff briefs.\n',
    'src/auth/README.md': '# Auth\n\nHandles login and logout for users. Main exports: login, logout, AuthError.\n',
    'src/auth/login.ts': [
      '/** Auth exports login, logout, AuthError. */',
      'export interface User { id: string; name: string }',
      'export function login(username: string, password: string): User { return { id: username, name: username || password }; }',
      'export function logout(): void {}',
      'export class AuthError extends Error {}',
      '',
    ].join('\n'),
    'src/ui/button.ts': 'export function Button(label: string): string { return `<button>${label}</button>`; }\n',
    'src/order/order.ts': 'export function createOrder(id: string): string { return id; }\nexport function cancelOrder(id: string): boolean { return Boolean(id); }\n',
    'tests/auth.test.ts': "import { login } from '../src/auth/login';\ntest('login accepts credentials', () => { expect(login('a', 'b')).toBeTruthy(); });\n",
  };
}

async function setupResumeFixture(): Promise<{ root: string; head: string }> {
  const project = tempProject();
  const root = project.root;
  initGit(root);
  writeFiles(root, resumeFixtureFiles());
  const head = commitAll(root, 'initial');

  await initProject({
    cwd: root,
    goal: 'Deliver a correct login flow',
    current: '完成登录功能：错误密码目前仍被视为登录成功',
    done: 'npm test',
    maxModules: 20,
    noLlm: true,
    env: cleanEnv(),
    now: () => INIT_NOW,
  });
  // A checkpoint with an explicit next step (also creates history checkpoint #1 and resets baseline at CHECKPOINT_NOW).
  await summarizeProject({
    cwd: root,
    noAi: true,
    newNext: '修复 tests/auth.test.ts 中 login 失败用例，运行 npm test',
    env: cleanEnv(),
    now: () => CHECKPOINT_NOW,
  });
  return { root, head };
}

function makeWorktreeDirty(root: string): void {
  writeFile(root, 'src/auth/login.ts', [
    '/** Auth exports login, logout, AuthError. */',
    'export interface User { id: string; name: string }',
    'export function login(username: string, password: string, remember = false): User { if (!password) return { id: "", name: "" }; return { id: username, name: remember ? username : password }; }',
    'export function logout(): void {}',
    'export class AuthError extends Error {}',
    '',
  ].join('\n'));
  writeFile(root, 'tests/auth.test.ts', [
    "import { login } from '../src/auth/login';",
    "test.only('login rejects empty password', () => { expect(login('alice', '')).toEqual({ id: '', name: '' }); });",
    "test('login accepts credentials', () => { expect(login('a', 'b')).toBeTruthy(); });",
    '',
  ].join('\n'));
  writeFile(root, 'src/ui/button.ts', 'export type ButtonVariant = "primary" | "ghost";\nexport function Button(label: string, variant: ButtonVariant = "primary"): string { return `<button data-v="${variant}">${label}</button>`; }\n');
}

function lineCount(text: string): number {
  return text.replace(/\n$/, '').split('\n').length;
}

describe('resume acceptance fixture: half-done login, failing test, uncommitted changes', () => {
  it('prints stale freshness, task, failing-test clue, uncommitted-change hint, related summary and unrelated index (<=300 lines)', async () => {
    const { root, head } = await setupResumeFixture();
    makeWorktreeDirty(root);
    const before = manifestOf(root);

    const result = buildResume({ cwd: root, env: cleanEnv(), now: () => RESUME_NOW });

    expect(result.level).toBe('stale');
    expect(result.changedCount).toBe(3);
    expect(result.taskRelatedCount).toBe(1);
    expect(result.changedPaths).toEqual(['src/auth/login.ts', 'src/ui/button.ts', 'tests/auth.test.ts']);
    expect(result.freshnessLine).toBe(
      `覆盖到 commit ${head.slice(0, 7)}（昨天）；此后 3 个文件变化，其中 1 个涉及当前任务模块。`,
    );
    expect(result.taskModules).toContain('src/auth');
    expect(result.taskModules).not.toContain('src/ui');
    expect(result.taskModules).not.toContain('tests');
    expect(result.taskModules).not.toContain('src/order');
    expect(result.uncommittedFiles).toEqual(['src/auth/login.ts', 'src/ui/button.ts', 'tests/auth.test.ts']);
    expect(result.testClues).toEqual([
      {
        relPath: 'tests/auth.test.ts',
        uncommitted: true,
        changedSinceBaseline: true,
        markers: ['only 聚焦标记'],
      },
    ]);

    const brief = result.brief;
    expect(brief).toContain('> 新鲜度：覆盖到 commit ' + head.slice(0, 7) + '（昨天）；此后 3 个文件变化，其中 1 个涉及当前任务模块。');
    expect(brief).toContain('状态已过期');
    expect(brief).toContain('请先运行 `pstate sync`');
    expect(brief).toContain('本工具不会自动执行');
    expect(brief).toContain('## 项目目标\nDeliver a correct login flow');
    expect(brief).toContain('- 当前任务：完成登录功能：错误密码目前仍被视为登录成功');
    expect(brief).toContain('- 下一步：修复 tests/auth.test.ts 中 login 失败用例，运行 npm test');
    expect(brief).toContain('- 怎么算完成：npm test');
    // Uncommitted-change hint + failing-test clue
    expect(brief).toContain('未提交改动：检测到 3 个未提交文件（src/auth/login.ts, src/ui/button.ts, tests/auth.test.ts）');
    expect(brief).toContain('失败测试线索');
    expect(brief).toContain('`tests/auth.test.ts`（未提交；自上次同步有变化；only 聚焦标记）');
    // Related module summary + unrelated one-line index
    expect(brief).toContain('## 任务相关模块');
    expect(brief).toContain('### 模块 `src/auth`（关键词命中：');
    expect(brief).toContain('- 职责：Handles login and logout for users.');
    expect(brief).toContain('## 其他模块一行索引');
    expect(brief).toContain('- `src/ui`（');
    expect(brief).toContain('- `src/order`（');
    expect(brief).toContain('### 模块 `src/auth`');
    expect(brief).not.toContain('### 模块 `src/ui`');
    expect(lineCount(brief)).toBeLessThanOrEqual(300);
    expect(result.briefLines).toBe(lineCount(brief));

    // resume never syncs by itself.
    const after = manifestOf(root);
    expect(after.baseline).toEqual(before.baseline);
    expect(after.stats.syncs).toBe(before.stats.syncs);
  });

  it('--print prompt is generic, <=30 lines and includes reading order, verification command and current task', async () => {
    const { root, head } = await setupResumeFixture();
    makeWorktreeDirty(root);
    const result = buildResume({ cwd: root, env: cleanEnv(), now: () => RESUME_NOW });
    const prompt = result.printPrompt;
    expect(lineCount(prompt)).toBeLessThanOrEqual(30);
    expect(result.printLines).toBeLessThanOrEqual(30);
    expect(prompt).toContain('`.project-state/STATE.md`');
    expect(prompt).toContain('`pstate resume`');
    expect(prompt).toContain('`pstate sync`');
    expect(prompt).toContain('新鲜度：覆盖到 commit ' + head.slice(0, 7));
    expect(prompt).toContain('当前任务：完成登录功能');
    expect(prompt).toContain('`npm test`');
    expect(prompt).toContain('失败测试线索');
    expect(prompt).toContain('不要重新通读整个仓库');
    expect(prompt).toContain('pstate summarize');
    expect(prompt).not.toContain('Claude Code');
    // Prompt gives actionable next step for non-fresh baselines.
    expect(prompt).toContain('先运行 `pstate sync`');
  });

  it('respects a lower resume.briefMaxLines from config and still prints the foot warning', async () => {
    const { root } = await setupResumeFixture();
    makeWorktreeDirty(root);
    const config = configFor(root);
    config.resume.briefMaxLines = 24;
    const result = buildResume({ cwd: root, env: cleanEnv(), config, now: () => RESUME_NOW });
    expect(lineCount(result.brief)).toBeLessThanOrEqual(24);
    expect(result.brief).toContain('简报已按 resume.briefMaxLines=24 截断');
  });
});

describe('resume freshness levels', () => {
  it('fresh -> facts-behind (unrelated module only) -> stale (task module affected), without auto-syncing', async () => {
    const { root, head } = await setupResumeFixture();
    const fresh = buildResume({ cwd: root, env: cleanEnv(), now: () => RESUME_NOW });
    expect(fresh.level).toBe('fresh');
    expect(fresh.changedCount).toBe(0);
    expect(fresh.taskRelatedCount).toBe(0);
    expect(fresh.freshnessLine).toBe(
      `覆盖到 commit ${head.slice(0, 7)}（昨天）；此后 0 个文件变化，其中 0 个涉及当前任务模块。`,
    );
    expect(fresh.brief).toContain('未提交改动：无（Git 工作区干净）');
    expect(fresh.brief).not.toContain('状态已过期');
    expect(fresh.printPrompt).toContain('基线是新鲜的');

    // Unrelated module only: facts-behind.
    writeFile(root, 'src/order/order.ts', 'export function createOrder(id: string): string { return id; }\nexport function cancelOrder(id: string): boolean { return Boolean(id); }\nexport function updateOrder(id: string, patch: string): boolean { return Boolean(id && patch); }\n');
    const behind = buildResume({ cwd: root, env: cleanEnv(), now: () => RESUME_NOW });
    expect(behind.level).toBe('facts-behind');
    expect(behind.changedCount).toBe(1);
    expect(behind.taskRelatedCount).toBe(0);
    expect(behind.freshnessLine).toContain('此后 1 个文件变化，其中 0 个涉及当前任务模块');
    expect(behind.brief).toContain('有非当前任务模块的改动');
    expect(behind.brief).not.toContain('状态已过期');
    expect(behind.brief).not.toContain('失败测试线索');
    expect(behind.uncommittedFiles).toEqual(['src/order/order.ts']);
    expect(behind.printPrompt).toContain('先运行 `pstate sync`');

    // Task-related module changes: stale.
    writeFile(root, 'src/auth/login.ts', (resumeFixtureFiles()['src/auth/login.ts'] ?? '').replace('(username: string, password: string)', '(username: string, password: string, remember: boolean)'));
    const stale = buildResume({ cwd: root, env: cleanEnv(), now: () => RESUME_NOW });
    expect(stale.level).toBe('stale');
    expect(stale.changedCount).toBe(2);
    expect(stale.taskRelatedCount).toBe(1);
    expect(stale.freshnessLine).toContain('此后 2 个文件变化，其中 1 个涉及当前任务模块');
    expect(stale.brief).toContain('状态已过期');
    expect(stale.printPrompt).toContain('先运行 `pstate sync`');
    // baseline and stats untouched by all three resume calls
    const manifest = manifestOf(root);
    expect(manifest.baseline.capturedAt).toBe(CHECKPOINT_NOW.toISOString());
    expect(manifest.stats.syncs).toBe(0);
  });
});

describe('resume relevance ranking and helpers', () => {
  it('ranks direct keyword matches first, adds meaningful same-directory/nested proximity, excludes unrelated modules', () => {
    const base = {
      version: 1 as const,
      baseline: { commit: null, workspaceHash: null, capturedAt: '2026-12-20T08:00:00.000Z' },
      files: {},
      task: { current: '修复 auth 登录', next: null },
      stats: { syncs: 0, llmCalls: 0, tokensUsed: 0, tokensSavedEstimate: 0 },
    };
    const manifest: Manifest = {
      ...base,
      modules: {
        'packages/auth/core': { summaryFile: 'modules/packages_auth_core.md', inputHash: 'h', symbols: ['login'], source: 'llm', stale: false, explored: true, updatedAt: 'x' },
        'packages/auth/ui': { summaryFile: 'modules/packages_auth_ui.md', inputHash: 'h', symbols: ['Card'], source: 'llm', stale: false, explored: true, updatedAt: 'x' },
        'src/ui': { summaryFile: 'modules/src_ui.md', inputHash: 'h', symbols: ['Button'], source: 'llm', stale: false, explored: true, updatedAt: 'x' },
        'src/orders': { summaryFile: 'modules/src_orders.md', inputHash: 'h', symbols: ['createOrder'], source: 'llm', stale: false, explored: true, updatedAt: 'x' },
        'src/auth': { summaryFile: 'modules/src_auth.md', inputHash: 'h', symbols: ['AuthService'], source: 'llm', stale: false, explored: true, updatedAt: 'x' },
      },
    };
    const summaries: Record<string, string> = {
      'packages/auth/core': '## 模块 packages/auth/core\n- 职责：Handles login and sessions.\n',
      'packages/auth/ui': '## 模块 packages/auth/ui\n- 职责：Shared widgets only.\n',
      'src/ui': '## 模块 src/ui\n- 职责：Buttons.\n',
      'src/orders': '## 模块 src/orders\n- 职责：Orders.\n',
      'src/auth': '## 模块 src/auth\n- 职责：Authentication service.\n',
    };
    const ranked = rankModulesForTask(manifest, summaries, manifest.task.current ?? '');
    const first = ranked[0]!;
    expect(first.module).toBe('packages/auth/core');
    expect(first.direct).toBe(true);
    expect(first.hits).toEqual(expect.arrayContaining(['auth', 'login']));
    expect(first.score).toBeGreaterThan(5);

    const names = ranked.map((r) => r.module);
    expect(names).toContain('src/auth'); // path token "auth"
    expect(names).toContain('packages/auth/ui'); // proximity: shared meaningful parent packages/auth
    const prox = ranked.find((r) => r.module === 'packages/auth/ui')!;
    expect(prox.direct).toBe(false);
    expect(prox.proximityTo).toBe('packages/auth/core');
    expect(prox.score).toBeCloseTo(0.5);
    // src/ui shares only "src" (a generic top-level container) with src/auth => NOT proximity.
    expect(names).not.toContain('src/ui');
    expect(names).not.toContain('src/orders');
    // Direct modules sort before proximity.
    const lastDirect = Math.max(...ranked.filter((r) => r.direct).map((r) => r.score));
    expect(lastDirect).toBeGreaterThan(0.5);
  });

  it('extracts Chinese bigrams + Latin identifiers + tiny bilingual aliases; detects test paths', () => {
    const kw = extractTaskKeywords('完成登录功能，修复 login 失败测试');
    expect(kw.cjk).toContain('登录');
    expect(kw.cjk).not.toContain('功能');
    expect(kw.latin).toEqual(expect.arrayContaining(['login', 'auth', 'signin']));
    expect(kw.latin).not.toContain('test');

    for (const p of ['tests/auth.test.ts', 'src/auth/login.test.ts', 'test/unit/a.js', 'src/__tests__/x.ts', 'pkg/test_utils.py', 'pkg/utils_test.py', 'spec/foo.spec.js']) {
      expect(isTestPath(p), p).toBe(true);
    }
    for (const p of ['src/auth/login.ts', 'src/latest/feature.ts', 'README.md', 'contest/entry.ts']) {
      expect(isTestPath(p), p).toBe(false);
    }
  });
});
