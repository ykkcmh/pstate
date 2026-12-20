import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { loadConfig, loadConfig as loadCfg } from '../src/core/config.js';
import type { LlmClient, LlmRequest, LlmResponse } from '../src/core/llm.js';
import { statePaths } from '../src/core/paths.js';
import type { Manifest, PstateConfig } from '../src/core/types.js';

export const CLI_PATH = path.resolve(process.cwd(), 'dist', 'cli.js');

export interface TempProject {
  root: string;
  cleanup: () => void;
}

export function makeTempProject(prefix = 'pstate-test-'): TempProject {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    root,
    cleanup: () => {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Windows may keep a lock briefly; temp dirs are safe to leave behind.
      }
    },
  };
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

export function writeFile(root: string, rel: string, content: string): void {
  writeFiles(root, { [rel]: content });
}

export function removeFile(root: string, rel: string): void {
  fs.rmSync(path.join(root, ...rel.split('/')), { force: true });
}

export function runGit(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
}

export function initGit(root: string): void {
  runGit(root, ['init', '-q']);
  runGit(root, ['config', 'user.email', 'test@example.com']);
  runGit(root, ['config', 'user.name', 'pstate test']);
  runGit(root, ['config', 'core.autocrlf', 'false']);
  runGit(root, ['config', 'commit.gpgsign', 'false']);
}

export function commitAll(root: string, message: string): string {
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-q', '--allow-empty', '-m', message]);
  return runGit(root, ['rev-parse', 'HEAD']);
}

export function headOf(root: string): string {
  return runGit(root, ['rev-parse', 'HEAD']);
}

export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('PSTATE_')) delete env[key];
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

export function configFor(root: string, extraEnv: Record<string, string> = {}): PstateConfig {
  return loadCfg(root, cleanEnv(extraEnv));
}

export function manifestOf(root: string, config?: PstateConfig): Manifest {
  const cfg = config ?? loadConfig(root, cleanEnv());
  const paths = statePaths(root, cfg);
  return JSON.parse(fs.readFileSync(paths.manifest, 'utf8')) as Manifest;
}

export function stateFile(root: string, name: string): string {
  return path.join(root, '.project-state', ...name.split('/'));
}

export function readState(root: string, name: string): string {
  return fs.readFileSync(stateFile(root, name), 'utf8');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface FakeLlmOptions {
  tokensPerCall?: number;
  onRequest?: (request: LlmRequest, callIndex: number, modules: ParsedRequestModule[]) => Partial<FakeSummary>[] | void;
  throwOnCall?: number;
  invalidJsonOnCall?: number;
}

export interface ParsedRequestModule {
  module: string;
  symbols: string[];
  skeleton: string;
  imports?: string[];
  harvest?: Array<{ source: string; text: string }>;
}

export interface FakeSummary {
  module: string;
  responsibility: string;
  interface: string;
  dependencies: string;
  notes: string;
  symbols: string[];
}

export function parseRequestModules(request: LlmRequest): ParsedRequestModule[] {
  const parsed = JSON.parse(request.user) as { modules: ParsedRequestModule[] };
  return parsed.modules;
}

/** Deterministic in-process mock provider for cache/token/batch tests. */
export class FakeLlm implements LlmClient {
  readonly requests: LlmRequest[] = [];
  calls = 0;
  readonly options: FakeLlmOptions;
  totalTokens = 0;

  constructor(options: FakeLlmOptions = {}) {
    this.options = options;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls += 1;
    const callIndex = this.calls;
    this.requests.push(request);
    if (this.options.throwOnCall === callIndex) {
      throw new Error(`mock provider failure on call ${callIndex}`);
    }
    if (this.options.invalidJsonOnCall === callIndex) {
      return { content: 'not json at all', totalTokens: this.options.tokensPerCall ?? 1000 };
    }
    const modules = parseRequestModules(request);
    const overrides = this.options.onRequest?.(request, callIndex, modules) ?? [];
    const summaries: FakeSummary[] = modules.map((m, idx) => {
      const base: FakeSummary = {
        module: m.module,
        responsibility: `Fake summary for ${m.module}`,
        interface: m.symbols.slice(0, 4).join(', '),
        dependencies: m.imports?.slice(0, 2).join(', ') ?? '',
        notes: 'mock summary',
        symbols: [...m.symbols],
      };
      return { ...base, ...(overrides[idx] ?? {}) };
    });
    const tokens = this.options.tokensPerCall ?? 1000;
    this.totalTokens += tokens;
    return {
      content: JSON.stringify({ summaries }),
      promptTokens: Math.floor(tokens * 0.8),
      completionTokens: tokens - Math.floor(tokens * 0.8),
      totalTokens: tokens,
    };
  }
}

export interface MockProvider {
  baseUrl: string;
  requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: any }>;
  close: () => Promise<void>;
}

/** Local OpenAI-compatible HTTP server for end-to-end CLI tests. CI never touches the internet. */
export async function startMockProvider(options: { tokensPerCall?: number } = {}): Promise<MockProvider> {
  const requests: MockProvider['requests'] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw);
        requests.push({ url: req.url ?? '', headers: req.headers, body });
        const userMessage = body.messages?.find((m: any) => m.role === 'user')?.content ?? '{"modules":[]}';
        const modules = JSON.parse(userMessage).modules as ParsedRequestModule[];
        const summaries = modules.map((m) => ({
          module: m.module,
          responsibility: `Mock HTTP summary for ${m.module}`,
          interface: m.symbols.slice(0, 4).join(', '),
          dependencies: m.imports?.slice(0, 2).join(', ') ?? '',
          notes: '',
          symbols: [...m.symbols],
        }));
        const tokens = options.tokensPerCall ?? 1234;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'mock-completion',
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ summaries }) } }],
            usage: { prompt_tokens: 1000, completion_tokens: tokens - 1000, total_tokens: tokens },
          }),
        );
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: (error as Error).message } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function providerEnv(provider: MockProvider, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return cleanEnv({
    PSTATE_BASE_URL: provider.baseUrl,
    PSTATE_API_KEY: 'test-key-not-real',
    PSTATE_MODEL: 'mock-model',
    ...extra,
  });
}

export interface CliRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function runCliProcess(cwd: string, args: string[], env: NodeJS.ProcessEnv = cleanEnv()): CliRunResult {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}
