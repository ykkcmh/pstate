import fs from 'node:fs';
import path from 'node:path';
import ignore from 'ignore';
import { loadConfig } from './config.js';
import { sha256 } from './hash.js';
import { toPosix } from './paths.js';
import type { PstateConfig, ScannedFile } from './types.js';

export const MAX_FILE_BYTES = 1024 * 1024;

const BUILTIN_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'out',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  'vendor',
  'target',
  '.idea',
  '.vscode',
  '.gradle',
  '.svelte-kit',
]);

const BUILTIN_FILES = new Set([
  '.gitignore',
  '.gitattributes',
  '.pstaterc.json',
  '.DS_Store',
  'Thumbs.db',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  'composer.lock',
  'Cargo.lock',
  'poetry.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'go.sum',
  'uv.lock',
  'flake.lock',
  'mix.lock',
  'pubspec.lock',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.psd', '.avif',
  '.pdf', '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.ogg', '.webm', '.flac', '.m4a',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.lib', '.class', '.jar', '.war',
  '.wasm', '.pyc', '.pyo', '.node', '.db', '.sqlite', '.sqlite3',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
]);

export interface IgnoreContext {
  root: string;
  config: PstateConfig;
  stateDirRel: string;
  matcher: ignore.Ignore;
}

export function buildIgnoreContext(root: string, config?: PstateConfig): IgnoreContext {
  const cfg = config ?? loadConfig(root);
  const matcher = ignore();
  matcher.add(cfg.ignore);
  const gitignorePath = path.join(root, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    try {
      matcher.add(fs.readFileSync(gitignorePath, 'utf8'));
    } catch {
      // An unreadable .gitignore must not block sync; built-in ignores still apply.
    }
  }
  return { root, config: cfg, stateDirRel: cfg.dir, matcher };
}

export function isSensitivePath(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  if (base.startsWith('.env')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (base.includes('credential') || base.includes('secret')) return true;
  return false;
}

function isStatePath(relPath: string, stateDirRel: string): boolean {
  return relPath === stateDirRel || relPath.startsWith(`${stateDirRel}/`);
}

/** Built-in ignore table. Never overridable by .gitignore negation. */
export function isBuiltinIgnored(relPath: string, stateDirRel: string): boolean {
  const rel = toPosix(relPath).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel) return false;
  if (isStatePath(rel, stateDirRel)) return true;
  const parts = rel.split('/');
  for (const part of parts.slice(0, -1)) {
    if (BUILTIN_DIRS.has(part)) return true;
  }
  const base = parts[parts.length - 1] ?? '';
  if (BUILTIN_FILES.has(base)) return true;
  if (base.endsWith('.lock')) return true;
  if (base.endsWith('.lockb')) return true;
  if (/\.min\.(js|mjs|cjs|css)$/i.test(base)) return true;
  if (/\.(bundle|chunk)\.js$/i.test(base)) return true;
  if (base.endsWith('.map')) return true;
  const ext = path.posix.extname(base).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;
  return false;
}

export function isIgnoredPath(relPath: string, ctx: IgnoreContext, isDirectory = false): boolean {
  const rel = toPosix(relPath).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel) return false;
  if (isBuiltinIgnored(rel, ctx.stateDirRel)) return true;
  const testPath = isDirectory ? `${rel}/` : rel;
  try {
    return ctx.matcher.ignores(testPath);
  } catch {
    return false;
  }
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8000);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export function isMinifiedContent(relPath: string, content: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  if (base.includes('.min.')) return true;
  if (!/\.(js|mjs|cjs|css)$/i.test(base)) return false;
  if (content.length < 2000) return false;
  const lines = content.split(/\r?\n/);
  const longest = Math.max(...lines.map((line) => line.length));
  return longest > 2000 && lines.length <= 8;
}

export interface RawFile {
  relPath: string;
  absPath: string;
  size: number;
  mtime: number;
}

/** Walk non-ignored regular files without reading their contents. */
export function walkProjectFiles(ctx: IgnoreContext): RawFile[] {
  const files: RawFile[] = [];

  const visit = (absDir: string, relDir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (isIgnoredPath(rel, ctx, true)) continue;
        visit(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isIgnoredPath(rel, ctx, false)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) continue;
      const ext = path.posix.extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) continue;
      files.push({ relPath: rel, absPath: abs, size: stat.size, mtime: Math.floor(stat.mtimeMs) });
    }
  };

  visit(ctx.root, '');
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return files;
}

/**
 * Read a single file if it passes built-in content filters.
 * Returns null for binary, oversized, minified or unreadable files.
 */
export function readScannableFile(
  root: string,
  relPath: string,
  ctx: IgnoreContext,
  stat?: { size: number; mtime: number },
): ScannedFile | null {
  if (isIgnoredPath(relPath, ctx, false)) return null;
  const absPath = path.join(root, ...relPath.split('/'));
  let fileStat = stat;
  if (!fileStat) {
    try {
      const s = fs.statSync(absPath);
      if (!s.isFile()) return null;
      fileStat = { size: s.size, mtime: Math.floor(s.mtimeMs) };
    } catch {
      return null;
    }
  }
  if (fileStat.size > MAX_FILE_BYTES) return null;
  if (isSensitivePath(relPath)) {
    // Secrets participate in content hashing, never in skeleton/harvest/LLM stages.
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(absPath);
    } catch {
      return null;
    }
    const content = buffer.toString('utf8');
    return {
      relPath,
      absPath,
      size: fileStat.size,
      mtime: fileStat.mtime,
      content,
      contentHash: sha256(buffer),
    };
  }
  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  if (isBinaryBuffer(buffer)) return null;
  const content = buffer.toString('utf8');
  if (isMinifiedContent(relPath, content)) return null;
  return {
    relPath,
    absPath,
    size: fileStat.size,
    mtime: fileStat.mtime,
    content,
    contentHash: sha256(buffer),
  };
}

/** Read every non-ignored text file. Used by init, snapshot hashing and full-reread estimates. */
export function scanAllFiles(root: string, config: PstateConfig, ctx?: IgnoreContext): ScannedFile[] {
  const context = ctx ?? buildIgnoreContext(root, config);
  const result: ScannedFile[] = [];
  for (const raw of walkProjectFiles(context)) {
    const scanned = readScannableFile(root, raw.relPath, context, { size: raw.size, mtime: raw.mtime });
    if (scanned) result.push(scanned);
  }
  return result;
}
