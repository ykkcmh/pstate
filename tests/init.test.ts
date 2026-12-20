import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/core/init.js';
import { estimatePromptTokens } from '../src/core/llm.js';
import {
  FakeLlm,
  cleanEnv,
  commitAll,
  initGit,
  makeTempProject,
  manifestOf,
  parseRequestModules,
  runGit,
  writeFile,
  writeFiles,
} from './helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempProject(prefix = 'pstate-init-') {
  const project = makeTempProject(prefix);
  cleanup.push(project.cleanup);
  return project;
}

const FIXED_NOW = () => new Date('2026-12-20T08:00:00.000Z');

function readState(root: string, name: string, dir = '.project-state'): string {
  return fs.readFileSync(path.join(root, dir, ...name.split('/')), 'utf8');
}

function projectBody(n: number): string {
  return Array.from({ length: n }, (_, i) =>
    `export function feature${i}(alpha${i}: string, beta${i}: number): string { return alpha${i} + String(beta${i}); }`,
  ).join('\n') + '\n';
}

describe('init sampling, budget and placeholders', () => {
  it('500-file project: entry + churn sampling <= 10 modules, LLM input <= 60k tokens, < 10 minutes', async () => {
    const project = tempProject('pstate-init-500-');
    const root = project.root;
    initGit(root);
    const started = Date.now();

    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'big-fixture', version: '1.0.0', main: 'src/m01/file01.ts' }, null, 2),
    };
    for (let m = 1; m <= 25; m += 1) {
      const mm = String(m).padStart(2, '0');
      for (let f = 1; f <= 20; f += 1) {
        const ff = String(f).padStart(2, '0');
        files[`src/m${mm}/file${ff}.ts`] =
          `export function m${mm}f${ff}(alpha: number, beta: string): string { return beta + alpha; }\nexport function helper${mm}${ff}(x: number): number { return x * 2; }\n`;
      }
    }
    files['src/m09/routes.ts'] = "export function register(app: { get: (p: string, h: unknown) => void }): void { app.get('/api/health', () => 'ok'); }\n";
    writeFiles(root, files);
    commitAll(root, 'initial: 500+ files');

    // Create git churn on m02..m08 (3 commits each).
    for (let round = 1; round <= 3; round += 1) {
      for (let m = 2; m <= 8; m += 1) {
        const mm = String(m).padStart(2, '0');
        const rel = `src/m${mm}/file01.ts`;
        const old = fs.readFileSync(path.join(root, 'src', `m${mm}`, 'file01.ts'), 'utf8');
        writeFile(root, rel, `${old}// churn round ${round}\n`);
      }
      commitAll(root, `churn round ${round}`);
    }

    const fake = new FakeLlm({ tokensPerCall: 1000 });
    const result = await initProject({
      cwd: root,
      goal: 'Prove incremental init stays small',
      current: 'Validate budget',
      done: 'npm test',
      llm: fake,
      env: cleanEnv(),
      now: FIXED_NOW,
    });
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(10 * 60 * 1000);

    expect(result.filesScanned).toBe(502);
    expect(result.modulesTotal).toBe(26); // 25 dirs + root (".")
    expect(result.selectedModules.length).toBe(10); // entry + churn hotspots, capped at hotModules=10
    expect(result.selectedModules.length).toBeLessThanOrEqual(10);
    expect(result.selectedModules).toEqual(
      expect.arrayContaining(['src/m01', 'src/m09', 'src/m02', 'src/m03', 'src/m04', 'src/m05', 'src/m06', 'src/m07', 'src/m08']),
    );
    expect(result.entryModules.sort()).toEqual(['src/m01', 'src/m09']);
    expect(result.placeholderModules.length).toBe(26 - 10);

    // Budget: every request was actually within limit and their sum stays <= 60k.
    expect(fake.calls).toBeGreaterThanOrEqual(1);
    let plannedInput = 0;
    const requestedModules: string[] = [];
    for (const request of fake.requests) {
      const estimate = estimatePromptTokens(request.system, request.user);
      plannedInput += estimate;
      expect(estimate).toBeLessThanOrEqual(24000);
      requestedModules.push(...parseRequestModules(request).map((m) => m.module));
    }
    expect(requestedModules.sort()).toEqual(result.selectedModules);
    expect(plannedInput).toBeLessThanOrEqual(60000);
    expect(result.budgetUsedEstimate).toBeLessThanOrEqual(60000);
    expect(result.llmCalls).toBe(fake.calls);
    expect(result.tokensUsed).toBe(fake.calls * 1000);

    const manifest = manifestOf(root);
    expect(Object.keys(manifest.modules)).toHaveLength(26);
    for (const key of result.selectedModules) {
      expect(manifest.modules[key]).toMatchObject({ source: 'llm', explored: true, stale: false });
      expect(readState(root, manifest.modules[key]!.summaryFile)).toContain(`Fake summary for ${key}`);
    }
    for (const key of result.placeholderModules) {
      expect(manifest.modules[key]).toMatchObject({ source: 'placeholder', explored: false, stale: false });
      const summary = readState(root, manifest.modules[key]!.summaryFile);
      const fileCount = Object.values(manifest.files).filter((record) => record.module === key).length;
      expect(summary).toContain(`未探索，约 ${fileCount} 文件`);
    }
    expect(manifest.stats).toMatchObject({ syncs: 0, llmCalls: fake.calls, tokensUsed: fake.calls * 1000 });
    expect(manifest.task.current).toBe('Validate budget');
    expect(manifest.task.next).toBeNull();
    expect(manifest.baseline.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(manifest.baseline.workspaceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.baseline.capturedAt).toBe('2026-12-20T08:00:00.000Z');

    const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore.split(/\r?\n/).filter((l) => l === '.project-state/modules/')).toHaveLength(1);
    expect(gitignore.split(/\r?\n/).filter((l) => l === '.project-state/history/')).toHaveLength(1);

    const projectMd = readState(root, 'PROJECT.md');
    expect(projectMd).toContain('Prove incremental init stays small');
    expect(projectMd).toContain('placeholder（未探索）');
    expect(projectMd).toContain('Fake summary for src/m02');
    const stateMd = readState(root, 'STATE.md');
    expect(stateMd).toContain('新鲜度：覆盖到 commit ');
    expect(stateMd).toContain('Validate budget');
    expect(stateMd).toContain('npm test');
  }, 120_000);

  it('honors a small init token budget by sampling fewer LLM modules and leaving placeholders', async () => {
    const project = tempProject('pstate-init-budget-');
    const root = project.root;
    const files: Record<string, string> = { 'package.json': JSON.stringify({ name: 'budget-fixture' }) };
    for (let m = 1; m <= 12; m += 1) {
      const mm = String(m).padStart(2, '0');
      files[`src/mod${mm}/index.ts`] = projectBody(15);
    }
    writeFiles(root, files);
    const fake = new FakeLlm({ tokensPerCall: 400 });
    const budget = 1500;
    const result = await initProject({
      cwd: root,
      goal: 'G',
      current: 'C',
      done: 'D',
      budget,
      llm: fake,
      env: cleanEnv(),
      now: FIXED_NOW,
    });
    expect(result.selectedModules.length).toBeGreaterThanOrEqual(1);
    expect(result.selectedModules.length).toBeLessThan(12);
    expect(result.placeholderModules.length).toBe(13 - result.selectedModules.length); // 12 module dirs + root package.json
    expect(result.budgetUsedEstimate).toBeLessThanOrEqual(budget);
    let actual = 0;
    for (const request of fake.requests) actual += estimatePromptTokens(request.system, request.user);
    expect(actual).toBeLessThanOrEqual(budget);
    expect(result.budget).toBe(budget);

    const manifest = manifestOf(root);
    expect(manifest.modules['.']).toMatchObject({ source: 'placeholder', explored: false });
    for (const key of result.selectedModules) expect(manifest.modules[key]!.source).toBe('llm');
    for (const key of result.placeholderModules) expect(manifest.modules[key]!.source).toBe('placeholder');
  });

  it('appends .gitignore entries idempotently and supports a custom state dir from .pstaterc.json', async () => {
    const project = tempProject('pstate-init-ignore-');
    const root = project.root;
    writeFiles(root, {
      'README.md': '# Ignore fixture\n\nFirst paragraph becomes the default goal when --goal is omitted.\n',
      'src/app.ts': 'export function main(): void {}\n',
      '.pstaterc.json': JSON.stringify({ dir: '.my-state', init: { hotModules: 1 } }, null, 2),
      '.gitignore': 'node_modules/\n.my-state/modules\n',
    });
    const result = await initProject({ cwd: root, current: 'C', done: 'npm test', noLlm: true, env: cleanEnv(), now: FIXED_NOW });
    expect(result.stateDir).toBe('.my-state');
    expect(fs.existsSync(path.join(root, '.my-state', 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.my-state', 'PROJECT.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.my-state', 'STATE.md'))).toBe(true);
    expect(fs.existsSync(path.join(root, '.project-state'))).toBe(false);

    let gitignoreLines = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/);
    // existing ".my-state/modules" (no slash) counts as already present
    expect(gitignoreLines.filter((l) => l.replace(/\/$/, '') === '.my-state/modules')).toHaveLength(1);
    expect(gitignoreLines.filter((l) => l === '.my-state/history/')).toHaveLength(1);
    expect(result.gitignoreAdded).toEqual(['.my-state/history/']);

    // force re-init keeps history, does not duplicate ignore entries, and preserves goal/done when flags omitted.
    const goalBefore = readState(root, 'PROJECT.md', '.my-state').match(/<!-- pstate:goal:start -->\n([\s\S]*?)\n<!-- pstate:goal:end -->/)?.[1];
    await initProject({ cwd: root, noLlm: true, force: true, env: cleanEnv(), now: FIXED_NOW });
    const result2 = await initProject({ cwd: root, noLlm: true, force: true, env: cleanEnv(), now: FIXED_NOW });
    expect(result2.gitignoreAdded).toEqual([]);
    gitignoreLines = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split(/\r?\n/);
    expect(gitignoreLines.filter((l) => l.replace(/\/$/, '') === '.my-state/modules')).toHaveLength(1);
    expect(gitignoreLines.filter((l) => l === '.my-state/history/')).toHaveLength(1);
    const goalAfter = readState(root, 'PROJECT.md', '.my-state').match(/<!-- pstate:goal:start -->\n([\s\S]*?)\n<!-- pstate:goal:end -->/)?.[1];
    expect(goalAfter).toBe(goalBefore);
    expect(goalAfter).toContain('First paragraph becomes the default goal');
    expect(readState(root, 'STATE.md', '.my-state')).toContain('npm test');
  });

  it('rejects double-init with an actionable error and preserves history on --force', async () => {
    const project = tempProject('pstate-init-force-');
    const root = project.root;
    writeFiles(root, { 'package.json': JSON.stringify({ name: 'force-fixture' }), 'src/a.ts': 'export const a = 1;\n' });
    await initProject({ cwd: root, goal: 'First goal', current: 'C', done: 'D', noLlm: true, env: cleanEnv(), now: FIXED_NOW });
    await expect(initProject({ cwd: root, goal: 'X', current: 'C', done: 'D', noLlm: true, env: cleanEnv() })).rejects.toMatchObject({
      name: 'PstateError',
      message: expect.stringContaining('already initialized'),
      hint: expect.stringContaining('--force'),
    });
    const historyDir = path.join(root, '.project-state', 'history', 'keep-me');
    fs.mkdirSync(historyDir, { recursive: true });
    fs.writeFileSync(path.join(historyDir, 'note.txt'), 'do not delete');
    await initProject({ cwd: root, goal: 'Second goal', current: 'C2', done: 'D2', noLlm: true, force: true, env: cleanEnv(), now: FIXED_NOW });
    expect(fs.readFileSync(path.join(historyDir, 'note.txt'), 'utf8')).toBe('do not delete');
    expect(readState(root, 'PROJECT.md')).toContain('Second goal');
    expect(readState(root, 'STATE.md')).toContain('C2');
  });

  it('works fully offline (no LLM configured): harvest summaries for sampled modules, skeleton for the rest', async () => {
    const project = tempProject('pstate-init-offline-');
    const root = project.root;
    writeFiles(root, {
      'README.md': '# Offline\n\nOffline fixture readme.\n',
      'src/auth/README.md': '# Auth\n\nHandles login. Exports login.\n',
      'src/auth/login.ts': 'export function login(user: string): boolean { return Boolean(user); }\n',
      'src/plain/util.ts': 'export function util(x: number): number { return x; }\n',
    });
    // No entry signals => deterministic fallback samples modules up to hotModules.
    const result = await initProject({ cwd: root, goal: 'G', current: 'C', done: 'D', noLlm: true, maxModules: 5, env: cleanEnv(), now: FIXED_NOW });
    expect(result.llmCalls).toBe(0);
    expect(result.tokensUsed).toBe(0);
    const manifest = manifestOf(root);
    expect(manifest.modules['src/auth']).toMatchObject({ source: 'harvest', explored: true });
    expect(manifest.modules['src/plain']).toMatchObject({ source: 'skeleton', explored: false });
    expect(readState(root, manifest.modules['src/plain']!.summaryFile)).toContain('待补充');
    expect(readState(root, manifest.modules['src/auth']!.summaryFile)).toContain('Handles login.');
  });
});
