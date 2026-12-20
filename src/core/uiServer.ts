import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { AddressInfo, Socket } from 'node:net';
import {
  CONFIG_FILE,
  isLlmConfigured,
  llmMissingReason,
  loadConfig,
} from './config.js';
import { PstateError } from './errors.js';
import {
  DEFAULT_DONE,
  DEFAULT_GOAL,
  detectProjectName,
  extractDoneFromState,
  extractGoalFromProject,
} from './assemble.js';
import { formatInitSummary, initProject } from './init.js';
import { SUMMARY_SCHEMA, SUMMARY_SYSTEM_PROMPT } from './llm.js';
import { readManifest, readSummary, readTextIfExists } from './manifest.js';
import { statePaths } from './paths.js';
import { buildResume, type ResumeResult } from './resume.js';
import { createLlmClient } from './summaryPipeline.js';
import { describeDryRun, syncProject } from './sync.js';
import { summarizeProject } from './summarize.js';
import type { Manifest, PstateConfig } from './types.js';

export interface UiServerOptions {
  /** Project root the console operates on. */
  root: string;
  /** Directory containing the built Vite assets (index.html + assets/). */
  assetsDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Loopback host; defaults to 127.0.0.1. */
  host?: string;
  /** 0 picks a free port. Defaults to 4318. */
  port?: number;
  /** Open the default browser on startup (CLI only). */
  openBrowser?: boolean;
}

export interface UiServer {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

type JsonValue = unknown;

function sendJson(res: ServerResponse, status: number, payload: JsonValue): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new PstateError('Request body is too large (limit 2 MB).', 'Send a smaller JSON payload.');
    }
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new PstateError(
      `Invalid JSON body: ${(error as Error).message}`,
      'Send an object with Content-Type: application/json.',
    );
  }
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return String(value);
}

function nonEmptyString(value: unknown, field: string): string | undefined {
  const text = optionalString(value)?.trim();
  return text ? text : undefined;
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw new PstateError(`Invalid ${field}: expected a positive integer.`, `Fix "${field}" and try again.`);
  }
  return num;
}

function optionalBoolean(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 'true';
}

interface ConfigValues {
  dir: string;
  moduleDepth: number;
  ignore: string[];
  llm: {
    baseUrl: string;
    model: string;
    apiKeyConfigured: boolean;
    maxInputTokens: number;
    includeHarvest: boolean;
  };
  init: { budget: number; hotModules: number };
  resume: { briefMaxLines: number };
}

function configValues(config: PstateConfig, fileExists: boolean): ConfigValues {
  return {
    dir: config.dir,
    moduleDepth: config.moduleDepth,
    ignore: config.ignore,
    llm: {
      baseUrl: config.llm.baseUrl ?? '',
      model: config.llm.model ?? '',
      apiKeyConfigured: Boolean(config.llm.apiKey),
      maxInputTokens: config.llm.maxInputTokens,
      includeHarvest: config.llm.includeHarvest,
    },
    init: { ...config.init },
    resume: { ...config.resume },
  };
  void fileExists;
}

function readRawConfigFile(root: string): Record<string, unknown> {
  const file = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new PstateError(
      `Cannot read ${CONFIG_FILE}: ${(error as Error).message}`,
      `Fix the JSON syntax in ${file}, or delete it to use defaults.`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PstateError(`Invalid ${CONFIG_FILE}: expected a JSON object.`, `Fix ${file} or delete it.`);
  }
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Merge a validated patch into .pstaterc.json, rolling back if the resulting config is invalid. */
function updateConfigFile(root: string, env: NodeJS.ProcessEnv, patch: Record<string, unknown>): ConfigValues {
  const file = path.join(root, CONFIG_FILE);
  const hadFile = fs.existsSync(file);
  const previous = hadFile ? fs.readFileSync(file, 'utf8') : null;
  const raw = readRawConfigFile(root);
  const next: Record<string, unknown> = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;

  const setOrDelete = (target: Record<string, unknown>, key: string, value: unknown): void => {
    if (value === null || value === undefined) delete target[key];
    else target[key] = value;
  };

  if ('dir' in patch) {
    const dir = optionalString(patch.dir)?.trim();
    if (!dir) delete next.dir;
    else next.dir = dir;
  }
  if ('moduleDepth' in patch) {
    if (patch.moduleDepth === null || patch.moduleDepth === '') delete next.moduleDepth;
    else next.moduleDepth = optionalPositiveInt(patch.moduleDepth, 'moduleDepth');
  }
  if ('ignore' in patch) {
    if (patch.ignore === null) delete next.ignore;
    else if (!Array.isArray(patch.ignore) || patch.ignore.some((v) => typeof v !== 'string')) {
      throw new PstateError('Invalid ignore: expected an array of glob strings.', 'Pass ignore as an array of strings.');
    } else next.ignore = patch.ignore;
  }

  const llmPatch = asRecord(patch.llm);
  if ('apiKey' in llmPatch) {
    throw new PstateError(
      'The LLM API key cannot be saved from the web console.',
      'Keep secrets in the PSTATE_API_KEY environment variable; the UI never writes API keys to disk.',
    );
  }
  if (Object.keys(llmPatch).length) {
    const llm = { ...asRecord(next.llm) };
    for (const key of ['baseUrl', 'model'] as const) {
      if (key in llmPatch) {
        const value = optionalString(llmPatch[key])?.trim();
        setOrDelete(llm, key, value || null);
      }
    }
    if ('maxInputTokens' in llmPatch) {
      if (llmPatch.maxInputTokens === null || llmPatch.maxInputTokens === '') delete llm.maxInputTokens;
      else llm.maxInputTokens = optionalPositiveInt(llmPatch.maxInputTokens, 'llm.maxInputTokens');
    }
    if ('includeHarvest' in llmPatch) {
      if (typeof llmPatch.includeHarvest !== 'boolean') {
        throw new PstateError('Invalid llm.includeHarvest: expected boolean.', 'Pass true or false.');
      }
      llm.includeHarvest = llmPatch.includeHarvest;
    }
    if (Object.keys(llm).length) next.llm = llm;
    else delete next.llm;
  }

  const initPatch = asRecord(patch.init);
  if (Object.keys(initPatch).length) {
    const init = { ...asRecord(next.init) };
    for (const key of ['budget', 'hotModules'] as const) {
      if (key in initPatch) {
        if (initPatch[key] === null || initPatch[key] === '') delete init[key];
        else init[key] = optionalPositiveInt(initPatch[key], `init.${key}`);
      }
    }
    if (Object.keys(init).length) next.init = init;
    else delete next.init;
  }

  const resumePatch = asRecord(patch.resume);
  if (Object.keys(resumePatch).length) {
    const resume = { ...asRecord(next.resume) };
    if ('briefMaxLines' in resumePatch) {
      if (resumePatch.briefMaxLines === null || resumePatch.briefMaxLines === '') delete resume.briefMaxLines;
      else resume.briefMaxLines = optionalPositiveInt(resumePatch.briefMaxLines, 'resume.briefMaxLines');
    }
    if (Object.keys(resume).length) next.resume = resume;
    else delete next.resume;
  }

  try {
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    const resolved = loadConfig(root, env);
    return configValues(resolved, true);
  } catch (error) {
    if (previous === null) {
      try {
        fs.unlinkSync(file);
      } catch {
        // ignore cleanup failure
      }
    } else {
      try {
        fs.writeFileSync(file, previous, 'utf8');
      } catch {
        // ignore rollback failure
      }
    }
    throw error;
  }
}

interface HistoryEntry {
  name: string;
  checkpoint: string;
  archivedAt: string | null;
  baseline: Manifest['baseline'] | null;
  task: Manifest['task'] | null;
  stats: Manifest['stats'] | null;
  hasSnapshot: {
    project: boolean;
    state: boolean;
    manifest: boolean;
  };
}

function listHistory(root: string, config: PstateConfig): HistoryEntry[] {
  const paths = statePaths(root, config);
  if (!fs.existsSync(paths.historyDir)) return [];
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(paths.historyDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
  return names.map((name) => {
    const dir = path.join(paths.historyDir, name);
    let meta: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      meta = asRecord(parsed);
    } catch {
      meta = {};
    }
    return {
      name,
      checkpoint: typeof meta.checkpoint === 'string' ? meta.checkpoint : name,
      archivedAt: typeof meta.archivedAt === 'string' ? meta.archivedAt : null,
      baseline: (meta.baseline as Manifest['baseline'] | undefined) ?? null,
      task: (meta.task as Manifest['task'] | undefined) ?? null,
      stats: (meta.stats as Manifest['stats'] | undefined) ?? null,
      hasSnapshot: {
        project: fs.existsSync(path.join(dir, 'PROJECT.md')),
        state: fs.existsSync(path.join(dir, 'STATE.md')),
        manifest: fs.existsSync(path.join(dir, 'manifest.json')),
      },
    };
  });
}

function readHistorySnapshot(root: string, config: PstateConfig, name: unknown): Record<string, unknown> {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) {
    throw new PstateError('Invalid history checkpoint name.', 'Pick a checkpoint from the history list.');
  }
  const paths = statePaths(root, config);
  const dir = path.join(paths.historyDir, name);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new PstateError(`History checkpoint not found: ${name}.`, 'Refresh the history list and try again.');
  }
  const meta = readTextIfExists(path.join(dir, 'meta.json'));
  return {
    name,
    project: readTextIfExists(path.join(dir, 'PROJECT.md')),
    state: readTextIfExists(path.join(dir, 'STATE.md')),
    meta: meta ? (JSON.parse(meta) as unknown) : null,
  };
}

interface UiModuleItem {
  module: string;
  summaryFile: string;
  source: string;
  stale: boolean;
  explored: boolean;
  updatedAt: string;
  inputHash: string;
  symbols: string[];
  files: string[];
  fileCount: number;
  responsibility: string;
  summary: string | null;
}

function buildOverview(root: string, env: NodeJS.ProcessEnv, config: PstateConfig): Record<string, unknown> {
  const paths = statePaths(root, config);
  const projectName = detectProjectName(root);
  const initialized = fs.existsSync(paths.manifest);
  const fileExists = fs.existsSync(path.join(root, CONFIG_FILE));
  const llm = {
    configured: isLlmConfigured(config),
    missingReason: llmMissingReason(config),
    model: config.llm.model,
    baseUrl: config.llm.baseUrl,
  };
  const history = listHistory(root, config);
  if (!initialized) {
    return {
      initialized: false,
      root,
      projectName,
      dir: config.dir,
      llm,
      configExists: fileExists,
      history,
    };
  }

  const manifest = readManifest(paths);
  const projectText = readTextIfExists(paths.project);
  const stateText = readTextIfExists(paths.state);
  const goal = extractGoalFromProject(projectText) ?? DEFAULT_GOAL;
  const done = extractDoneFromState(stateText) || DEFAULT_DONE;
  const summaries: Record<string, string> = {};
  for (const key of Object.keys(manifest.modules).sort()) {
    const text = readSummary(paths, manifest.modules[key]!.summaryFile);
    if (text !== null) summaries[key] = text;
  }

  const filesByModule = new Map<string, string[]>();
  for (const [relPath, file] of Object.entries(manifest.files)) {
    const list = filesByModule.get(file.module) ?? [];
    list.push(relPath);
    filesByModule.set(file.module, list);
  }

  const modules: UiModuleItem[] = Object.keys(manifest.modules)
    .sort()
    .map((moduleKey) => {
      const record = manifest.modules[moduleKey]!;
      const summary = summaries[moduleKey] ?? null;
      const files = (filesByModule.get(moduleKey) ?? []).sort();
      let responsibility = '（摘要缺失）';
      if (summary) {
        const match = summary.match(/^- 职责：(.+)$/m);
        responsibility = match?.[1]?.trim() ?? '（未填写职责）';
      }
      return {
        module: moduleKey,
        summaryFile: record.summaryFile,
        source: record.source,
        stale: record.stale,
        explored: record.explored,
        updatedAt: record.updatedAt,
        inputHash: record.inputHash,
        symbols: record.symbols,
        files,
        fileCount: files.length,
        responsibility,
        summary,
      };
    });

  let resume: ResumeResult;
  try {
    resume = buildResume({ cwd: root, env, config });
  } catch (error) {
    // Overview should still render even if a resume scan degrades; surface a readable error field.
    throw error;
  }

  return {
    initialized: true,
    root,
    projectName,
    dir: config.dir,
    configExists: fileExists,
    llm,
    goal,
    done,
    task: manifest.task,
    stats: manifest.stats,
    baseline: manifest.baseline,
    freshness: {
      level: resume.level,
      line: resume.freshnessLine,
      changedCount: resume.changedCount,
      taskRelatedCount: resume.taskRelatedCount,
      changedPaths: resume.changedPaths,
      taskModules: resume.taskModules,
      relatedModules: resume.relatedModules,
      uncommittedFiles: resume.uncommittedFiles,
      testClues: resume.testClues,
      brief: resume.brief,
      briefLines: resume.briefLines,
      printPrompt: resume.printPrompt,
      printLines: resume.printLines,
    },
    modules,
    moduleCount: modules.length,
    staleCount: modules.filter((m) => m.stale).length,
    history,
  };
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.ico':
      return 'image/x-icon';
    case '.woff':
      return 'font/woff';
    case '.woff2':
      return 'font/woff2';
    default:
      return 'application/octet-stream';
  }
}

function serveStatic(req: IncomingMessage, res: ServerResponse, assetsDir: string | undefined, pathname: string): void {
  if (!assetsDir || !fs.existsSync(assetsDir)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('pstate web UI assets are not built. Run `npm run build` in the pstate repo, or reinstall the package.');
    return;
  }
  const assetsRoot = path.resolve(assetsDir);
  let decoded = '/';
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = '/';
  }
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  let candidate = path.resolve(assetsRoot, relative);
  const inside = candidate === assetsRoot || candidate.startsWith(assetsRoot + path.sep);
  if (!inside) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    // SPA fallback for non-API GET requests that look like app routes.
    if (!path.extname(decoded)) {
      candidate = path.join(assetsRoot, 'index.html');
    }
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const stat = fs.statSync(candidate);
  const isIndex = path.basename(candidate) === 'index.html';
  res.writeHead(200, {
    'content-type': contentTypeFor(candidate),
    'content-length': stat.size,
    'cache-control': isIndex ? 'no-store' : 'public, max-age=3600',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(candidate).pipe(res);
}

function launchBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Opening a browser is best-effort; the URL is also printed to stdout.
  }
}

export async function startUiServer(options: UiServerOptions): Promise<UiServer> {
  const root = path.resolve(options.root);
  const env = options.env ?? process.env;
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4318;
  if (!fs.existsSync(root)) {
    throw new PstateError(`Project root does not exist: ${root}`, 'Pass an existing project directory via --cwd.');
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const method = req.method ?? 'GET';
        const url = new URL(req.url ?? '/', `http://${host}`);
        const pathname = url.pathname;
        if (!pathname.startsWith('/api/')) {
          if (method !== 'GET' && method !== 'HEAD') {
            res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Method not allowed');
            return;
          }
          serveStatic(req, res, options.assetsDir, pathname);
          return;
        }

        if (method === 'GET' && pathname === '/api/overview') {
          const config = loadConfig(root, env);
          sendJson(res, 200, buildOverview(root, env, config));
          return;
        }
        if (method === 'GET' && pathname === '/api/config') {
          const config = loadConfig(root, env);
          sendJson(res, 200, {
            file: CONFIG_FILE,
            filePath: path.join(root, CONFIG_FILE),
            exists: fs.existsSync(path.join(root, CONFIG_FILE)),
            values: configValues(config, fs.existsSync(path.join(root, CONFIG_FILE))),
            llm: {
              configured: isLlmConfigured(config),
              missingReason: llmMissingReason(config),
            },
          });
          return;
        }
        if (method === 'PUT' && pathname === '/api/config') {
          const body = await readJsonBody(req);
          const values = updateConfigFile(root, env, body);
          sendJson(res, 200, { ok: true, values });
          return;
        }
        if (method === 'GET' && pathname === '/api/module') {
          const config = loadConfig(root, env);
          const moduleKey = url.searchParams.get('module') ?? '';
          const overview = buildOverview(root, env, config);
          const modules = (overview.modules as UiModuleItem[] | undefined) ?? [];
          const found = modules.find((m) => m.module === moduleKey);
          if (!found) {
            throw new PstateError(`Module not found: ${moduleKey}`, 'Refresh the module list and try again.');
          }
          sendJson(res, 200, found);
          return;
        }
        if (method === 'GET' && pathname === '/api/history') {
          const config = loadConfig(root, env);
          sendJson(res, 200, { snapshot: readHistorySnapshot(root, config, url.searchParams.get('name')) });
          return;
        }
        if (method === 'POST' && pathname === '/api/init') {
          const body = await readJsonBody(req);
          const result = await initProject({
            cwd: root,
            env,
            goal: nonEmptyString(body.goal, 'goal'),
            current: nonEmptyString(body.current, 'current'),
            done: nonEmptyString(body.done, 'done'),
            budget: optionalPositiveInt(body.budget, 'budget'),
            maxModules: optionalPositiveInt(body.maxModules, 'maxModules'),
            noLlm: optionalBoolean(body.noLlm) || body.ai === false,
            force: optionalBoolean(body.force),
          });
          sendJson(res, 200, { result, summary: formatInitSummary(result) });
          return;
        }
        if (method === 'POST' && pathname === '/api/sync/preview') {
          const body = await readJsonBody(req);
          const result = await syncProject({
            cwd: root,
            env,
            dryRun: true,
            noLlm: optionalBoolean(body.noLlm),
          });
          sendJson(res, 200, {
            text: describeDryRun(result),
            filesChanged: result.filesChanged,
            modulesUpdated: result.modulesUpdated,
            dirtyModules: result.dirtyModules,
            dirtyReasons: result.dirtyReasons,
            nonsemantic: result.nonsemantic,
            removedModules: result.removedModules,
            changedPaths: result.changedPaths,
          });
          return;
        }
        if (method === 'POST' && pathname === '/api/sync') {
          const body = await readJsonBody(req);
          const result = await syncProject({
            cwd: root,
            env,
            noLlm: optionalBoolean(body.noLlm),
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/summarize') {
          const body = await readJsonBody(req);
          const newCurrent =
            body.newCurrent === undefined
              ? undefined
              : body.newCurrent === null
                ? null
                : String(body.newCurrent);
          const newNext =
            body.newNext === undefined ? undefined : body.newNext === null ? null : String(body.newNext);
          const result = await summarizeProject({
            cwd: root,
            env,
            noAi: optionalBoolean(body.noAi),
            clearNext: optionalBoolean(body.clearNext),
            clearCurrent: optionalBoolean(body.clearCurrent),
            newCurrent,
            newNext,
          });
          sendJson(res, 200, result);
          return;
        }
        if (method === 'POST' && pathname === '/api/llm/test') {
          const config = loadConfig(root, env);
          const client = createLlmClient(config);
          if (!client) {
            throw new PstateError(
              'LLM is not configured.',
              `Set the missing environment variables: ${llmMissingReason(config)}.`,
            );
          }
          const startedAt = Date.now();
          try {
            const response = await client.complete({
              model: config.llm.model ?? 'pstate',
              system: SUMMARY_SYSTEM_PROMPT,
              user: JSON.stringify({ modules: [] }),
              schema: SUMMARY_SCHEMA,
              maxInputTokens: config.llm.maxInputTokens,
              maxOutputTokens: 128,
            });
            sendJson(res, 200, {
              ok: true,
              model: config.llm.model,
              baseUrl: config.llm.baseUrl,
              latencyMs: Date.now() - startedAt,
              tokens: response.totalTokens ?? null,
            });
          } catch (error) {
            sendJson(res, 200, {
              ok: false,
              model: config.llm.model,
              latencyMs: Date.now() - startedAt,
              error: (error as Error).message,
            });
          }
          return;
        }
        sendJson(res, 404, { error: { message: `Unknown API route: ${method} ${pathname}`, hint: 'Check the URL and method.' } });
      } catch (error) {
        const isPstate = error instanceof PstateError;
        const status = isPstate ? 400 : 500;
        const message = (error as Error)?.message ?? String(error);
        const hint = isPstate ? (error as PstateError).hint : undefined;
        if (!res.headersSent) {
          sendJson(res, status, { error: { message, ...(hint ? { hint } : {}) } });
        } else {
          res.end();
        }
      }
    })();
  });

  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const actualPort = address.port;
  const url = `http://${host}:${actualPort}`;
  if (options.openBrowser) launchBrowser(url);

  return {
    host,
    port: actualPort,
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        for (const socket of sockets) socket.destroy();
      }),
  };
}
