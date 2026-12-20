import path from 'node:path';
import type { ExtractedSkeleton } from '../core/types.js';
import { sha256 } from '../core/hash.js';
import { extractJsTs, TSJS_EXTENSIONS } from './tsjs.js';
import { extractPython, PYTHON_EXTENSIONS } from './python.js';

export type Extractor = (filePath: string, content: string) => ExtractedSkeleton;

/**
 * Extractor registry. v0.1 ships regex/heuristic extractors for TS/JS and
 * Python; replacing them with tree-sitter later only requires new functions
 * with the same `(filePath, content) => ExtractedSkeleton` signature.
 */
export function extractorFor(filePath: string): Extractor | null {
  const ext = path.posix.extname(filePath.replace(/\\/g, '/')).toLowerCase();
  if (TSJS_EXTENSIONS.has(ext)) return extractJsTs;
  if (PYTHON_EXTENSIONS.has(ext)) return extractPython;
  return null;
}

export function isSupportedSource(filePath: string): boolean {
  return extractorFor(filePath) !== null;
}

/** Never throws: a failed extraction degrades to a plain-text file. */
export function extractSkeleton(filePath: string, content: string): ExtractedSkeleton {
  const extractor = extractorFor(filePath);
  if (!extractor) {
    return { ok: false, symbols: [], interfaceItems: [], skeleton: '', docs: [], imports: [] };
  }
  try {
    return extractor(filePath, content);
  } catch {
    return { ok: false, symbols: [], interfaceItems: [], skeleton: '', docs: [], imports: [] };
  }
}

export function interfaceHashOf(extracted: ExtractedSkeleton): string | null {
  if (!extracted.ok) return null;
  return sha256([...extracted.interfaceItems].sort().join('\n'));
}
