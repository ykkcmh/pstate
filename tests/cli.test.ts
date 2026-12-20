import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  CLI_PATH,
  cleanEnv,
  commitAll,
  configFor,
  initGit,
  makeTempProject,
  manifestOf,
  providerEnv,
  readState,
  runCliProcess,
  startMockProvider,
  stateFile,
  writeFile,
  writeFiles,
} from './helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempProject(prefix = 'pstate-cli-') {
  const project = makeTempProject(prefix);
  cleanup.push(project.cleanup);
  return project;
}

function baseFiles(): Record<string, string> {
  return {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'cli-fixture', version: '1.0.0', description: 'CLI fixture app', main: 'src/auth/login.ts' }, null, 2),
    'README.md': '# CLI fixture\n\nA small login app used to test the CLI.\n',
    'src/auth/README.md': '# Auth\n\nHandles login and logout for users. Main exports: login, logout.\n',
    'src/auth/login.ts': [
      "export function login(username: string, password: string): string { return username || password; }",
      'export function logout(): void {}',
      '',
    ].join('\n'),
    'src/auth/credentials.ts': 'export const CREDENTIALS = "SUPER_SECRET_CREDENTIAL_VALUE";\n',
    'src/order/order.ts': 'export function createOrder(id: string): string { return id; }\n',
    'tests/auth.test.ts': "import { login } from '../src/auth/login';\ntest('login works', () => { expect(login('a', 'b')).toBeTruthy(); });\n",
  };
}

function initGitFixture(): { root: string; head: string } {
  const project = tempProject();
  const root = project.root;
  initGit(root);
  writeFiles(root, baseFiles());
  const head = commitAll(root, 'initial');
  return { root, head };
}

function lineCount(text: string): number {
  return text.replace(/\n$/, '').split('\n').length;
}

function interactiveIo() {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number };
  const stderr = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdout.isTTY = true;
  stdout.columns = 100;
  let out = '';
  let err = '';
  stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  stderr.on('data', (chunk) => {
    err += chunk.toString();
  });
  return {
    io: { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WritableStream, stderr: stderr as unknown as NodeJS.WritableStream },
    feed: (text: string) => stdin.write(text),
    output: () => ({ out, err }),
  };
}

async function withTimeout<T>(promise: Promise<T>, ms = 15_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('interactive CLI timed out')), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runCliAsync(cwd: string, args: string[], env: NodeJS.ProcessEnv = cleanEnv()): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

async function feedLines(feed: (text: string) => void, lines: string[], delayMs = 150): Promise<void> {
  for (const line of lines) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    feed(`${line}\n`);
  }
}

describe('CLI: init / sync / resume / summarize end-to-end (no network, no real key)', () => {
  it('supports --version and --help without side effects', () => {
    const version = runCliProcess(process.cwd(), ['--version']);
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe('0.2.0');
    const help = runCliProcess(process.cwd(), ['--help']);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage: pstate');
    expect(help.stdout).toContain('init');
    expect(help.stdout).toContain('resume');
  });

  it('runs init non-interactively, then sync --dry-run, sync, and resume with the built bin', async () => {
    const { root } = initGitFixture();
    const initRun = runCliProcess(root, [
      '--cwd', root, 'init',
      '--goal', 'Deliver a safe login flow',
      '--current', 'Half-done login',
      '--done', 'npm test',
      '--no-llm',
    ]);
    expect(initRun.status).toBe(0);
    expect(initRun.stdout).toContain('pstate init:');
    expect(initRun.stdout).toContain('sampled');
    expect(initRun.stdout).toContain('next: pstate resume');
    expect(fs.existsSync(stateFile(root, 'PROJECT.md'))).toBe(true);
    expect(fs.existsSync(stateFile(root, 'STATE.md'))).toBe(true);
    expect(fs.existsSync(stateFile(root, 'manifest.json'))).toBe(true);
    expect(readState(root, 'PROJECT.md')).toContain('Deliver a safe login flow');
    expect(readState(root, 'STATE.md')).toContain('Half-done login');
    expect(fs.readFileSync(`${root}/.gitignore`, 'utf8')).toContain('.project-state/modules/');
    expect(fs.readFileSync(`${root}/.gitignore`, 'utf8')).toContain('.project-state/history/');

    const cleanDry = runCliProcess(root, ['--cwd', root, 'sync', '--dry-run', '--no-llm']);
    expect(cleanDry.status).toBe(0);
    expect(cleanDry.stdout).toContain('0 files changed, 0 modules would be rebuilt');

    writeFile(root, 'src/auth/login.ts', "export function login(username: string, password: string, remember = false): string { return username || password; }\nexport function logout(): void {}\n");
    const dirtyDry = runCliProcess(root, ['--cwd', root, 'sync', '--dry-run', '--no-llm']);
    expect(dirtyDry.status).toBe(0);
    expect(dirtyDry.stdout).toContain('1 files changed, 1 modules would be rebuilt');
    expect(dirtyDry.stdout).toContain('- src/auth: src/auth/login.ts（导出接口/签名变化）');
    // Dry run must not write.
    const beforeSync = manifestOf(root);
    expect(beforeSync.files['src/auth/login.ts']!.contentHash).not.toContain('remember');
    expect(beforeSync.baseline.commit).not.toBeNull();

    const syncRun = runCliProcess(root, ['--cwd', root, 'sync', '--no-llm']);
    expect(syncRun.status).toBe(0);
    expect(syncRun.stdout).toContain('pstate sync:');
    expect(syncRun.stdout).toContain('LLM: 0 calls');
    expect(syncRun.stdout).toContain('Saved ≈');
    expect(syncRun.stdout).toContain('Next: pstate resume');
    expect(syncRun.stderr).toBe('');

    const secondSync = runCliProcess(root, ['--cwd', root, 'sync']);
    expect(secondSync.status).toBe(0);
    expect(secondSync.stdout).toContain('0 files changed, 0 modules semantically updated');
    expect(secondSync.stdout).toContain('LLM: 0 calls');

    const resumeRun = runCliProcess(root, ['--cwd', root, 'resume']);
    expect(resumeRun.status).toBe(0);
    expect(resumeRun.stdout).toContain('# 接手简报');
    expect(resumeRun.stdout).toContain('新鲜度：');
    expect(resumeRun.stdout).toContain('## 当前任务与进度');
    expect(lineCount(resumeRun.stdout)).toBeLessThanOrEqual(300);

    const printRun = runCliProcess(root, ['--cwd', root, 'resume', '--print']);
    expect(printRun.status).toBe(0);
    expect(printRun.stdout).toContain('你是接手本项目的 AI Agent');
    expect(printRun.stdout).toContain('`pstate resume`');
    expect(lineCount(printRun.stdout)).toBeLessThanOrEqual(30);
  });

  it('asks the three init questions interactively and clears completed next on interactive summarize', async () => {
    const { root } = initGitFixture();
    const initIo = interactiveIo();
    const initPromise = withTimeout(runCli(['node', 'pstate', '--cwd', root, 'init', '--no-llm'], initIo.io));
    await feedLines(initIo.feed, ['Ship a login feature', 'Building the login error path', 'npm test']);
    const initCode = await initPromise;
    expect(initCode).toBe(0);
    expect(initIo.output().out).toContain('3/3 怎么算完成');
    expect(readState(root, 'PROJECT.md')).toContain('Ship a login feature');
    expect(readState(root, 'STATE.md')).toContain('Building the login error path');
    expect(readState(root, 'STATE.md')).toContain('npm test');

    const summarizeIo = interactiveIo();
    const summarizePromise = withTimeout(runCli(['node', 'pstate', '--cwd', root, 'summarize', '--no-ai'], summarizeIo.io));
    await feedLines(summarizeIo.feed, ['y']);
    const summarizeCode = await summarizePromise;
    expect(summarizeCode).toBe(0);
    const sumOut = summarizeIo.output().out;
    expect(sumOut).toContain('当前任务「Building the login error path」已完成？');
    expect(sumOut).toContain('pstate summarize: archived checkpoint');
    expect(sumOut).toContain('LLM: 0 calls, ~0 tokens.');
    expect(sumOut).toContain('Baseline reset to current workspace');
    expect(sumOut).toContain('Next: pstate resume');
    const manifest = manifestOf(root);
    expect(manifest.task.current).toBeNull();
    const historyDir = stateFile(root, 'history');
    expect(fs.readdirSync(historyDir).length).toBeGreaterThan(0);
  });

  it('prints actionable errors with non-zero exit codes', () => {
    const project = tempProject();
    const notInit = runCliProcess(project.root, ['--cwd', project.root, 'sync']);
    expect(notInit.status).toBe(1);
    expect(notInit.stderr).toContain('pstate:');
    expect(notInit.stderr.toLowerCase()).toContain('pstate init');

    const { root } = initGitFixture();
    const badFlag = runCliProcess(root, ['--cwd', root, 'init', '--budget', '0']);
    expect(badFlag.status).toBe(1);
    expect(badFlag.stderr).toContain('Invalid --budget value "0"');
    expect(badFlag.stderr).toContain('--budget 10');

    const first = runCliProcess(root, ['--cwd', root, 'init', '--no-llm', '--goal', 'g', '--current', 'c', '--done', 'd']);
    expect(first.status).toBe(0);
    const second = runCliProcess(root, ['--cwd', root, 'init', '--no-llm']);
    expect(second.status).toBe(1);
    expect(second.stderr).toContain('already initialized');
    expect(second.stderr).toContain('--force');
  });
});

describe('CLI LLM flow with local OpenAI-compatible mock provider', () => {
  it('calls only the local mock, keeps sensitive content out of prompts, and makes zero LLM calls on a no-change sync', async () => {
    const { root } = initGitFixture();
    const provider = await startMockProvider({ tokensPerCall: 500 });
    cleanup.push(() => void provider.close());
    const env = providerEnv(provider);

    const initRun = await runCliAsync(root, ['--cwd', root, 'init', '--goal', 'g', '--current', 'c', '--done', 'npm test'], env);
    expect(initRun.status).toBe(0);
    expect(provider.requests.length).toBeGreaterThan(0);
    const firstBody = provider.requests[0]!.body;
    expect(provider.requests[0]!.url).toContain('/chat/completions');
    expect(provider.requests[0]!.headers.authorization).toBe('Bearer test-key-not-real');
    expect(firstBody.model).toBe('mock-model');
    expect(firstBody.response_format.type).toBe('json_schema');
    expect(firstBody.response_format.json_schema.strict).toBe(true);
    const allInitRequests = JSON.stringify(provider.requests.map((r) => r.body));
    expect(allInitRequests).not.toContain('SUPER_SECRET_CREDENTIAL_VALUE');
    expect(allInitRequests).not.toContain('credentials.ts');
    expect(initRun.stdout).toContain('LLM:');
    expect(manifestOf(root).stats.llmCalls).toBe(provider.requests.length);

    const callsAfterInit = provider.requests.length;
    const noChange = await runCliAsync(root, ['--cwd', root, 'sync'], env);
    expect(noChange.status).toBe(0);
    expect(noChange.stdout).toContain('LLM: 0 calls');
    expect(provider.requests.length).toBe(callsAfterInit);
    expect(manifestOf(root).stats.llmCalls).toBe(callsAfterInit);

    writeFile(root, 'src/order/order.ts', 'export function createOrder(id: string, priority: number = 0): string { return id + priority; }\n');
    const changed = await runCliAsync(root, ['--cwd', root, 'sync'], env);
    expect(changed.status).toBe(0);
    expect(provider.requests.length).toBeGreaterThan(callsAfterInit);
    expect(changed.stdout).toContain('LLM: 1 call');
    expect(manifestOf(root).stats.llmCalls).toBe(provider.requests.length);

    const summarizeRun = await runCliAsync(root, ['--cwd', root, 'summarize', '--no-ai', '--clear-next'], env);
    expect(summarizeRun.status).toBe(0);
    expect(summarizeRun.stdout).toContain('LLM: 0 calls, ~0 tokens.');
    expect(provider.requests.length).toBe(callsAfterInit + 1);
  });
});
