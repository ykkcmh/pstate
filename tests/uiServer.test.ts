import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { startUiServer, type UiServer } from '../src/core/uiServer.js';
import {
  CLI_PATH,
  cleanEnv,
  commitAll,
  initGit,
  makeTempProject,
  manifestOf,
  providerEnv,
  readState,
  startMockProvider,
  writeFile,
  writeFiles,
} from './helpers.js';

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function assetsDir(): string {
  return path.resolve(process.cwd(), 'dist', 'web');
}

function fixtureFiles(): Record<string, string> {
  return {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'ui-fixture', version: '1.0.0', description: 'UI fixture app', main: 'src/auth/login.ts' }, null, 2),
    'README.md': '# UI fixture\n\nA small login app used for the local web console.\n',
    'src/auth/README.md': '# Auth\n\nHandles login and logout for users. Main exports: login, logout.\n',
    'src/auth/login.ts': [
      'export function login(username: string, password: string): string { return username || password; }',
      'export function logout(): void {}',
      '',
    ].join('\n'),
    'src/order/order.ts': 'export function createOrder(id: string): string { return id; }\n',
    'tests/auth.test.ts': "import { login } from '../src/auth/login';\ntest('login works', () => { expect(login('a', 'b')).toBeTruthy(); });\n",
  };
}

async function makeServer(env = cleanEnv()): Promise<{ root: string; server: UiServer; base: string }> {
  const project = makeTempProject('pstate-ui-');
  const root = project.root;
  initGit(root);
  writeFiles(root, fixtureFiles());
  commitAll(root, 'initial');
  const server = await startUiServer({ root, assetsDir: assetsDir(), env, port: 0, openBrowser: false });
  cleanup.push(async () => {
    await server.close();
    project.cleanup();
  });
  return { root, server, base: server.url };
}

async function req<T = any>(base: string, method: string, apiPath: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`${base}${apiPath}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

describe('local web console server (127.0.0.1, no external network)', () => {
  it('serves the built SPA with fallback and blocks static traversal', async () => {
    const { base } = await makeServer();
    const index = await fetch(`${base}/`);
    expect(index.status).toBe(200);
    expect(index.headers.get('content-type')).toContain('text/html');
    const html = await index.text();
    expect(html).toContain('<div id="root"></div>');

    const spa = await fetch(`${base}/modules/deep-link`);
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain('<div id="root"></div>');

    const traversal = await fetch(`${base}/..%2F..%2Fpackage.json`);
    const traversalText = await traversal.text();
    expect(traversalText).not.toContain('"name": "pstate"');

    const missing = await fetch(`${base}/api/does-not-exist`);
    expect(missing.status).toBe(404);
    const missingBody = (await missing.json()) as { error: { message: string } };
    expect(missingBody.error.message).toContain('Unknown API route');
  });

  it('walks the complete UI workflow: overview -> init -> sync -> module -> summarize -> history -> config', async () => {
    const { root, base } = await makeServer();

    const before = await req(base, 'GET', '/api/overview');
    expect(before.status).toBe(200);
    expect(before.data.initialized).toBe(false);
    expect(before.data.llm.configured).toBe(false);
    expect(before.data.history).toEqual([]);

    const init = await req(base, 'POST', '/api/init', {
      goal: 'Deliver a safe login flow',
      current: 'Finish login error handling',
      done: 'npm test',
      noLlm: true,
    });
    expect(init.status).toBe(200);
    expect(init.data.summary).toContain('pstate init:');
    expect(init.data.result.filesScanned).toBeGreaterThan(0);
    expect(readState(root, 'PROJECT.md')).toContain('Deliver a safe login flow');
    expect(readState(root, 'STATE.md')).toContain('Finish login error handling');

    const afterInit = await req(base, 'GET', '/api/overview');
    expect(afterInit.data.initialized).toBe(true);
    expect(afterInit.data.projectName).toBe('ui-fixture');
    expect(afterInit.data.goal).toBe('Deliver a safe login flow');
    expect(afterInit.data.task.current).toBe('Finish login error handling');
    expect(afterInit.data.freshness.level).toBe('fresh');
    expect(afterInit.data.freshness.brief).toContain('# 接手简报');
    expect(afterInit.data.freshness.printPrompt).toContain('`pstate resume`');
    expect(afterInit.data.moduleCount).toBeGreaterThanOrEqual(3);
    expect(afterInit.data.staleCount).toBe(0);
    const authModule = afterInit.data.modules.find((m: any) => m.module === 'src/auth');
    expect(authModule).toBeTruthy();
    expect(authModule.source).toBe('harvest');
    expect(authModule.files).toContain('src/auth/login.ts');
    expect(authModule.responsibility).toContain('Handles login');

    const moduleDetail = await req(base, 'GET', '/api/module?module=src%2Fauth');
    expect(moduleDetail.status).toBe(200);
    expect(moduleDetail.data.module).toBe('src/auth');
    expect(moduleDetail.data.symbols).toEqual(expect.arrayContaining(['login', 'logout']));
    const badModule = await req(base, 'GET', '/api/module?module=nope');
    expect(badModule.status).toBe(400);
    expect(badModule.data.error.message).toContain('Module not found');

    // Dirty workspace: overview freshness becomes stale (login interface changed).
    writeFile(root, 'src/auth/login.ts', [
      'export function login(username: string, password: string, remember = false): string { return username || password; }',
      'export function logout(): void {}',
      '',
    ].join('\n'));
    writeFile(root, 'tests/auth.test.ts', [
      "import { login } from '../src/auth/login';",
      "test.only('login rejects empty password', () => { expect(login('alice', '')).toBeTruthy(); });",
      '',
    ].join('\n'));
    const dirtyOverview = await req(base, 'GET', '/api/overview');
    expect(dirtyOverview.data.freshness.level).toBe('stale');
    expect(dirtyOverview.data.freshness.changedCount).toBe(2);
    expect(dirtyOverview.data.freshness.testClues[0].relPath).toBe('tests/auth.test.ts');
    expect(dirtyOverview.data.freshness.brief).toContain('状态已过期');

    const preview = await req(base, 'POST', '/api/sync/preview', { noLlm: true });
    expect(preview.status).toBe(200);
    expect(preview.data.modulesUpdated).toBe(1);
    expect(preview.data.dirtyModules).toContain('src/auth');
    expect(preview.data.text).toContain('- src/auth: src/auth/login.ts');
    expect(manifestOf(root).files['src/auth/login.ts']!.contentHash).not.toContain('remember');

    const sync = await req(base, 'POST', '/api/sync', { noLlm: true });
    expect(sync.status).toBe(200);
    expect(sync.data.modulesUpdated).toBe(1);
    expect(sync.data.llmCalls).toBe(0);
    expect(sync.data.billText).toContain('pstate sync:');
    expect(sync.data.billText).toContain('LLM: 0 calls');
    expect(sync.data.warnings).toEqual([]);

    const cleanAgain = await req(base, 'GET', '/api/overview');
    expect(cleanAgain.data.freshness.level).toBe('fresh');
    expect(cleanAgain.data.stats.syncs).toBe(1);
    expect(cleanAgain.data.stats.llmCalls).toBe(0);

    const noChangePreview = await req(base, 'POST', '/api/sync/preview', { noLlm: true });
    expect(noChangePreview.data.filesChanged).toBe(0);
    expect(noChangePreview.data.text).toContain('0 modules would be rebuilt');

    // Summarize: set next step and archive; then clear it and archive again.
    const sum1 = await req(base, 'POST', '/api/summarize', {
      noAi: true,
      newNext: '修复 tests/auth.test.ts 中 login 失败用例，运行 npm test',
    });
    expect(sum1.status).toBe(200);
    expect(sum1.data.checkpoint).toBeTruthy();
    expect(sum1.data.llmCalls).toBe(0);
    expect(sum1.data.llmCalls).toBe(0);
    const m1 = manifestOf(root);
    expect(m1.task.next).toBe('修复 tests/auth.test.ts 中 login 失败用例，运行 npm test');
    expect(fs.existsSync(path.join(root, '.project-state', 'history', sum1.data.checkpoint, 'meta.json'))).toBe(true);

    const afterSum1 = await req(base, 'GET', '/api/overview');
    expect(afterSum1.data.history.length).toBe(1);
    expect(afterSum1.data.task.next).toBe('修复 tests/auth.test.ts 中 login 失败用例，运行 npm test');
    const hist = await req(base, 'GET', `/api/history?name=${encodeURIComponent(sum1.data.checkpoint)}`);
    expect(hist.status).toBe(200);
    expect(hist.data.snapshot.project).toContain('# PROJECT.md');
    expect(hist.data.snapshot.state).toContain('# STATE.md');
    expect(hist.data.snapshot.meta.task.current).toBe('Finish login error handling');
    expect(hist.data.snapshot.meta.task.next).toBeNull();
    const badHist = await req(base, 'GET', '/api/history?name=..%2F..%2Fsecret');
    expect(badHist.status).toBe(400);

    const sum2 = await req(base, 'POST', '/api/summarize', { noAi: true, clearNext: true });
    expect(sum2.status).toBe(200);
    expect(sum2.data.cleared).toEqual(['next']);
    expect(manifestOf(root).task.next).toBeNull();
    expect((await req(base, 'GET', '/api/overview')).data.history.length).toBe(2);

    // Config read/update + validation + no API-key writes.
    const cfgBefore = await req(base, 'GET', '/api/config');
    expect(cfgBefore.status).toBe(200);
    expect(cfgBefore.data.file).toBe('.pstaterc.json');
    expect(cfgBefore.data.values.resume.briefMaxLines).toBe(300);
    expect(cfgBefore.data.values.llm.apiKeyConfigured).toBe(false);

    const cfgSave = await req(base, 'PUT', '/api/config', {
      moduleDepth: 3,
      ignore: ['node_modules/**', 'dist/**', '*.lock', 'generated/**'],
      resume: { briefMaxLines: 120 },
      init: { hotModules: 6 },
    });
    expect(cfgSave.status).toBe(200);
    expect(cfgSave.data.values.moduleDepth).toBe(3);
    expect(cfgSave.data.values.resume.briefMaxLines).toBe(120);
    expect(cfgSave.data.values.init.hotModules).toBe(6);
    expect(cfgSave.data.values.ignore).toContain('generated/**');
    const savedFile = JSON.parse(fs.readFileSync(path.join(root, '.pstaterc.json'), 'utf8'));
    expect(savedFile.moduleDepth).toBe(3);
    expect(savedFile.resume.briefMaxLines).toBe(120);

    const cfgBad = await req(base, 'PUT', '/api/config', { moduleDepth: 0 });
    expect(cfgBad.status).toBe(400);
    expect(cfgBad.data.error.message).toContain('Invalid');
    expect(JSON.parse(fs.readFileSync(path.join(root, '.pstaterc.json'), 'utf8')).moduleDepth).toBe(3);

    const cfgKey = await req(base, 'PUT', '/api/config', { llm: { apiKey: 'sk-should-never-be-saved' } });
    expect(cfgKey.status).toBe(400);
    expect(cfgKey.data.error.message).toContain('API key cannot be saved');
    expect(fs.readFileSync(path.join(root, '.pstaterc.json'), 'utf8')).not.toContain('sk-should-never-be-saved');

    const llmMissing = await req(base, 'POST', '/api/llm/test', {});
    expect(llmMissing.status).toBe(400);
    expect(llmMissing.data.error.hint).toContain('PSTATE_');

    const badJson = await fetch(`${base}/api/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad json',
    });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as any).error.message).toContain('Invalid JSON body');
  });

  it('tests the configured LLM through the local mock provider', async () => {
    const provider = await startMockProvider({ tokensPerCall: 321 });
    cleanup.push(() => provider.close());
    const { base } = await makeServer(providerEnv(provider));

    const res = await req(base, 'POST', '/api/llm/test', {});
    expect(res.status).toBe(200);
    expect(res.data.ok).toBe(true);
    expect(res.data.model).toBe('mock-model');
    expect(res.data.tokens).toBe(321);
    expect(res.data.latencyMs).toBeGreaterThanOrEqual(0);
    expect(provider.requests.length).toBe(1);
    expect(provider.requests[0]!.headers.authorization).toBe('Bearer test-key-not-real');
  });

  it('pstate ui starts a local server with the built assets and reports its URL', async () => {
    const project = makeTempProject('pstate-ui-cli-');
    cleanup.push(project.cleanup);
    const root = project.root;
    writeFiles(root, fixtureFiles());

    const child = spawn(process.execPath, [CLI_PATH, '--cwd', root, 'ui', '--port', '0', '--no-open'], {
      cwd: root,
      env: cleanEnv(),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    cleanup.push(async () => {
      child.kill();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
    });

    const deadline = Date.now() + 15_000;
    let url = '';
    const marker = 'pstate ui: http://127.0.0.1:';
    while (Date.now() < deadline) {
      const idx = stdout.indexOf(marker);
      if (idx >= 0) {
        const rest = stdout.slice(idx + marker.length);
        const digits = rest.match(/^[0-9]+/);
        if (digits) {
          url = 'http://127.0.0.1:' + digits[0];
          if (stdout.includes('Press Ctrl+C to stop.')) break;
        }
      }
      if (child.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    expect(stderr).toBe('');
    expect(url.startsWith('http://127.0.0.1:')).toBe(true);
    expect(Number(url.split(':').pop())).toBeGreaterThan(0);
    expect(stdout).toContain(`Project: ${root}`);
    expect(stdout).toContain('Local only (127.0.0.1)');

    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root"></div>');
    const overview = await req(url, 'GET', '/api/overview');
    expect(overview.status).toBe(200);
    expect(overview.data.root).toBe(root);
    expect(overview.data.initialized).toBe(false);
  });
});
