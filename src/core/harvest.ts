import fs from 'node:fs';
import path from 'node:path';
import type { ExtractedSkeleton, HarvestResult, HarvestText, PstateConfig } from './types.js';
import { MAX_FILE_BYTES, isBinaryBuffer } from './files.js';

export interface HarvestFileInput {
  relPath: string;
  extracted?: ExtractedSkeleton;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentioned(haystackLower: string, symbol: string): boolean {
  const needle = symbol.toLowerCase();
  if (!needle) return false;
  if (/^[a-z_$][\w$]*$/i.test(needle)) {
    const re = new RegExp(`(^|[^a-z0-9_$])${escapeRegex(needle)}(?=$|[^a-z0-9_$])`, 'i');
    return re.test(haystackLower);
  }
  return haystackLower.includes(needle);
}

function readModuleReadme(moduleDir: string): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(moduleDir);
  } catch {
    return null;
  }
  const readme = entries.filter((name) => /^readme(\.[a-z0-9]+)?$/i.test(name)).sort()[0];
  if (!readme) return null;
  const abs = path.join(moduleDir, readme);
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const buf = fs.readFileSync(abs);
    if (isBinaryBuffer(buf)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

function readPackageDescription(moduleDir: string): string | null {
  const abs = path.join(moduleDir, 'package.json');
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof (parsed as { description?: unknown }).description === 'string') {
      const desc = (parsed as { description: string }).description.trim();
      return desc || null;
    }
  } catch {
    // Missing or invalid package.json is not an error for harvesting.
  }
  return null;
}

/**
 * Zero-token harvest from module directory README, package.json description,
 * and docstrings / module-level comments extracted from source files.
 */
export function harvestModule(
  root: string,
  moduleKey: string,
  symbols: string[],
  files: HarvestFileInput[],
  config?: PstateConfig,
): HarvestResult {
  void config;
  const moduleDir = moduleKey === '.' ? root : path.join(root, ...moduleKey.split('/'));
  const texts: HarvestText[] = [];
  const imports = new Set<string>();

  const readme = readModuleReadme(moduleDir);
  if (readme && readme.trim()) texts.push({ source: `${moduleKey === '.' ? '' : `${moduleKey}/`}README.md`, text: readme });

  const pkgDesc = readPackageDescription(moduleDir);
  if (pkgDesc) texts.push({ source: `${moduleKey === '.' ? '' : `${moduleKey}/`}package.json#description`, text: pkgDesc });

  for (const entry of [...files].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    if (!entry.extracted?.ok) continue;
    for (const imp of entry.extracted.imports) imports.add(imp);
    for (const doc of entry.extracted.docs) {
      if (doc.trim()) texts.push({ source: entry.relPath, text: doc });
    }
  }

  const joined = texts.map((item) => item.text).join('\n').toLowerCase();
  const uniqueSymbols = [...new Set(symbols)].sort();
  let hitSymbols: string[];
  let missingSymbols: string[];
  let coverage: number;
  let sufficient: boolean;

  if (uniqueSymbols.length === 0) {
    hitSymbols = [];
    missingSymbols = [];
    coverage = joined.trim().length >= 20 ? 1 : 0;
    sufficient = texts.length > 0 && joined.trim().length >= 20;
  } else {
    hitSymbols = uniqueSymbols.filter((symbol) => mentioned(joined, symbol));
    missingSymbols = uniqueSymbols.filter((symbol) => !hitSymbols.includes(symbol));
    coverage = hitSymbols.length / uniqueSymbols.length;
    sufficient = texts.length > 0 && joined.trim().length > 0 && coverage >= 0.6;
  }

  return {
    texts,
    imports: [...imports].sort(),
    coverage: Math.round(coverage * 1000) / 1000,
    sufficient,
    hitSymbols,
    missingSymbols,
  };
}

/** Clip harvest texts for the LLM prompt; READMEs can be huge and cost tokens. */
export function clipHarvestTexts(texts: HarvestText[], maxTexts = 3, maxCharsPerText = 600, maxTotalChars = 1500): HarvestText[] {
  const out: HarvestText[] = [];
  let total = 0;
  for (const item of texts) {
    if (out.length >= maxTexts || total >= maxTotalChars) break;
    const room = Math.min(maxCharsPerText, maxTotalChars - total);
    let content = item.text.replace(/\s+/g, ' ').trim();
    if (content.length > room) content = `${content.slice(0, Math.max(0, room - 1))}…`;
    if (!content) continue;
    out.push({ source: item.source, text: content });
    total += content.length;
  }
  return out;
}

/** Deterministically pick a one-sentence responsibility from harvest texts. */
export function harvestResponsibility(harvest: HarvestResult): string {
  for (const item of harvest.texts) {
    const cleaned = item.text
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\r/g, '');
    const paragraphs = cleaned.split(/\n\s*\n/);
    for (const paragraph of paragraphs) {
      const lines = paragraph
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#') && !line.startsWith('<') && !/^[-=]{3,}$/.test(line));
      if (!lines.length) continue;
      let text = lines
        .map((line) => line.replace(/^([-*+]|\d+[.)])\s+/, ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text.length < 10) continue;
      if (/^(badge|build|npm|license|ci)\b/i.test(text)) continue;
      const sentenceEnd = /[。！？!?]|\.\s/.exec(text);
      if (sentenceEnd) {
        const endIdx = sentenceEnd.index + (sentenceEnd[0] === '. ' ? 1 : sentenceEnd[0].length);
        text = text.slice(0, endIdx).trim();
      }
      if (text.length > 96) text = `${text.slice(0, 95).trim()}…`;
      return text || '未提供职责说明';
    }
  }
  return '未提供职责说明';
}
