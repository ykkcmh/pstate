import type { ExtractedSkeleton } from '../core/types.js';

export const PYTHON_EXTENSIONS = new Set(['.py']);

interface TripleSpan {
  start: number;
  end: number;
  quote: string;
}

interface PyScan {
  src: string;
  masked: string;
  noComments: string;
  error: string | null;
  triples: TripleSpan[];
}

function blankRange(arr: string[], from: number, to: number): void {
  for (let k = from; k < to; k += 1) {
    if (arr[k] !== '\n') arr[k] = ' ';
  }
}

function scanPython(input: string): PyScan {
  const src = input.replace(/\r\n?/g, '\n');
  const len = src.length;
  const masked = src.split('');
  const noComments = src.split('');
  const triples: TripleSpan[] = [];
  const stack: Array<{ ch: string; idx: number }> = [];
  const closingFor: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  let error: string | null = null;
  let i = 0;

  while (i < len && !error) {
    const ch = src[i] as string;
    if (ch === '#') {
      let end = src.indexOf('\n', i);
      if (end === -1) end = len;
      blankRange(masked, i, end);
      blankRange(noComments, i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const isTriple = src[i + 1] === ch && src[i + 2] === ch;
      if (isTriple) {
        const quote = ch.repeat(3);
        let j = i + 3;
        let closed = false;
        while (j < len) {
          const c = src[j] as string;
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (src.startsWith(quote, j)) {
            closed = true;
            j += 3;
            break;
          }
          j += 1;
        }
        if (!closed) {
          error = 'unterminated triple-quoted string';
          break;
        }
        triples.push({ start: i, end: j, quote });
        blankRange(masked, i, j);
        i = j;
        continue;
      }
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const c = src[j] as string;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '\n') break;
        if (c === ch) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        error = 'unterminated string literal';
        break;
      }
      blankRange(masked, i, j);
      i = j;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, idx: i });
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop();
      if (!top || closingFor[top.ch] !== ch) {
        error = `unbalanced "${ch}" at offset ${i}`;
        break;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  if (!error && stack.length > 0) {
    const top = stack[stack.length - 1]!;
    error = `unclosed "${top.ch}" at offset ${top.idx}`;
  }
  return { src, masked: masked.join(''), noComments: noComments.join(''), error, triples };
}

export function normalizePySignature(input: string): string {
  return input
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)/g, ')')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s*:\s*/g, ': ')
    .replace(/\s*->\s*/g, ' -> ')
    .replace(/\s+/g, ' ')
    .trim();
}

function indentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === ' ') width += 1;
    else if (ch === '\t') width += 4;
    else break;
  }
  return width;
}

interface LineInfo {
  text: string;
  masked: string;
  start: number;
  indent: number;
}

function lineInfos(src: string, noComments: string, masked: string): LineInfo[] {
  const infos: LineInfo[] = [];
  let start = 0;
  for (const raw of src.split('\n')) {
    const len = raw.length;
    const nc = noComments.slice(start, start + len);
    const mk = masked.slice(start, start + len);
    infos.push({ text: nc, masked: mk, start, indent: indentWidth(nc) });
    start += len + 1;
  }
  return infos;
}

/** Given a `(` index in masked, return the `:` ending the def/class header. */
function findPyHeaderEnd(masked: string, openParen: number): number {
  let depth = 0;
  for (let i = openParen; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ':' && depth === 0) return i;
    else if (depth === 0 && ch === '\n') {
      // Header without parentheses closure or colon; keep scanning only if brackets are still open.
      return -1;
    }
  }
  return -1;
}

/** Header end for a class definition (no parentheses required). */
function findPyClassColon(masked: string, from: number): number {
  let depth = 0;
  for (let i = from; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ':' && depth === 0) return i;
    else if (ch === '\n' && depth === 0) return -1;
  }
  return -1;
}

function cleanDocstring(raw: string): string {
  const lines = raw.split('\n').map((line) => line.trim());
  const joined = lines.filter(Boolean).join(' ');
  return joined.replace(/\s+/g, ' ').trim();
}

function extractPyDocs(src: string, triples: TripleSpan[]): string[] {
  const docs: string[] = [];
  const seen = new Set<string>();
  const push = (text: string): void => {
    const cleaned = text.trim();
    if (cleaned.length < 8 || seen.has(cleaned)) return;
    seen.add(cleaned);
    docs.push(cleaned.slice(0, 800));
  };

  // Leading comment block (after shebang/encoding lines).
  const leading = /^(?:#![^\n]*\n)?(?:[ \t]*#[^\n]*\n?)*/.exec(src);
  if (leading) {
    const comments = leading[0]
      .split('\n')
      .filter((line) => line.trim().startsWith('#') && !line.trim().startsWith('#!'))
      .map((line) => line.replace(/^\s*#\s?/, '').trim())
      .filter((line) => !/^-\*-.*-\*-$/.test(line));
    if (comments.length) push(comments.join(' '));
  }

  const srcLines = src.split('\n');
  for (const span of triples) {
    const lineStart = src.lastIndexOf('\n', span.start - 1) + 1;
    const prefix = src.slice(lineStart, span.start);
    if (prefix.trim() !== '') continue;
    // Module docstring: nothing but blank/comment lines before it.
    let beforeLines = src.slice(0, lineStart).split('\n').filter((line) => line.trim() !== '');
    const onlyComments = beforeLines.every((line) => line.trim().startsWith('#'));
    const prevRawLine = beforeLines.length ? beforeLines[beforeLines.length - 1]!.trim() : '';
    const endsWithColon = prevRawLine.endsWith(':');
    if (onlyComments || endsWithColon) {
      push(cleanDocstring(src.slice(span.start + 3, span.end - 3)));
    }
    void srcLines;
  }
  return docs;
}

function extractImports(noComments: string): string[] {
  const found = new Set<string>();
  for (const rawLine of noComments.split('\n')) {
    const line = rawLine.trim();
    let m = /^from\s+([.\w]+)\s+import\b/.exec(line);
    if (m) {
      found.add(m[1]!);
      continue;
    }
    m = /^import\s+(.+)$/.exec(line);
    if (m) {
      for (const part of m[1]!.split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (name) found.add(name);
      }
    }
  }
  return [...found].sort();
}

function extractRoutes(noComments: string): string[] {
  const routes: string[] = [];
  const re = /^@\s*([A-Za-z_]\w*)\.(get|post|put|patch|delete|options|head|route)\(\s*(['"])([^'"]+)\3([^)]*)\)/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments))) {
    const receiver = m[1]!;
    if (!/(app|router|blueprint|bp|api|server|application)$/i.test(receiver)) continue;
    const method = m[2]!;
    const pathValue = m[4]!;
    if (method === 'route') {
      const methodsPart = /methods\s*=\s*[\[(]([^\])]*)[\])]/.exec(m[5] ?? '');      const methods = methodsPart
        ? [...methodsPart[1]!.matchAll(/['"]([A-Za-z]+)['"]/g)].map((x) => x[1]!.toUpperCase())
        : ['GET'];
      for (const item of methods) routes.push(`route ${item} ${pathValue}`);
    } else {
      routes.push(`route ${method.toUpperCase()} ${pathValue}`);
    }
  }
  return routes;
}

function extractEnv(noComments: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /os\.environ\[\s*['"]([^'"]+)['"]\s*\]/g,
    /os\.environ\.get\(\s*['"]([^'"]+)['"]/g,
    /os\.getenv\(\s*['"]([^'"]+)['"]/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(noComments))) found.add(m[1]!);
  }
  return [...found];
}

function plainResult(): ExtractedSkeleton {
  return { ok: false, symbols: [], interfaceItems: [], skeleton: '', docs: [], imports: [] };
}

export function extractPython(filePath: string, content: string): ExtractedSkeleton {
  const scan = scanPython(content);
  if (scan.error) return plainResult();
  const { src, masked, noComments, triples } = scan;
  const infos = lineInfos(src, noComments, masked);

  const explicitAll = new Set<string>();
  let hasAll = false;
  const allMatch = /^__all__\s*(?::[^=\n]+)?=\s*[\[(]([\s\S]*?)[\])]/m.exec(noComments);
  if (allMatch) {
    hasAll = true;
    for (const q of allMatch[1]!.matchAll(/['"]([^'"]+)['"]/g)) explicitAll.add(q[1]!);
  }

  const items: string[] = [];
  const symbols = new Set<string>();
  const isExported = (name: string): boolean => !name.startsWith('_') && (!hasAll || explicitAll.has(name));

  let li = 0;
  while (li < infos.length) {
    const info = infos[li]!;
    if (info.indent !== 0) {
      li += 1;
      continue;
    }
    const text = info.text;
    const stripped = text.trim();
    if (!stripped) {
      li += 1;
      continue;
    }
    const firstNonWs = text.length - text.trimStart().length;

    // Top-level function
    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(stripped);
    if (defMatch) {
      const name = defMatch[1]!;
      const absStart = info.start + firstNonWs;
      const openParen = noComments.indexOf('(', absStart);
      const end = findPyHeaderEnd(masked, openParen);
      if (end > 0 && isExported(name)) {
        items.push(normalizePySignature(noComments.slice(absStart, end)));
        symbols.add(name);
      }
      li += 1;
      continue;
    }

    // Top-level class
    const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(stripped);
    if (classMatch) {
      const className = classMatch[1]!;
      const absStart = info.start + firstNonWs;
      const afterName = absStart + stripped.indexOf(className) + className.length;
      const end = findPyClassColon(masked, afterName);
      const exported = isExported(className);
      if (end > 0 && exported) {
        items.push(normalizePySignature(noComments.slice(absStart, end)));
        symbols.add(className);
      }
      // Methods immediately inside the class body, at the first `def` indentation level.
      let methodIndent: number | null = null;
      let lj = li + 1;
      while (lj < infos.length) {
        const inner = infos[lj]!;
        const innerStripped = inner.text.trim();
        if (!innerStripped) {
          lj += 1;
          continue;
        }
        if (inner.indent === 0) break;
        const mdef = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(innerStripped);
        if (mdef) {
          if (methodIndent === null) methodIndent = inner.indent;
          if (inner.indent === methodIndent) {
            const methodName = mdef[1]!;
            const methodVisible = !methodName.startsWith('_') || methodName === '__init__';
            if (exported && methodVisible) {
              const mStart = inner.start + (inner.text.length - inner.text.trimStart().length);
              const mParen = noComments.indexOf('(', mStart);
              const mEnd = findPyHeaderEnd(masked, mParen);
              if (mEnd > 0) {
                const sig = normalizePySignature(noComments.slice(mStart, mEnd));
                items.push(`${className}.${sig}`);
              }
            }
          }
        }
        lj += 1;
      }
      li += 1;
      continue;
    }

    // Top-level assignment (constants / type aliases / public variables)
    const assign = /^([A-Za-z_]\w*)\s*(?::\s*([^=\n]+?))?\s*=(?!=)/.exec(stripped);
    if (assign) {
      const name = assign[1]!;
      if (name !== '__all__' && name !== '__name__' && isExported(name)) {
        symbols.add(name);
        const typeText = assign[2] ? normalizePySignature(assign[2]) : '';
        items.push(typeText ? `${name}: ${typeText}` : name);
      }
    }
    li += 1;
  }

  for (const route of extractRoutes(noComments)) items.push(route);
  for (const env of extractEnv(noComments)) items.push(`env ${env}`);

  const uniqueItems = [...new Set(items)].sort();
  const sortedSymbols = [...symbols].sort();
  const header = `# skeleton: ${filePath}`;
  const skeleton = uniqueItems.length
    ? `${header}\n${uniqueItems.join('\n')}`
    : `${header}\n# (no exported symbols or interface entries)`;

  return {
    ok: true,
    symbols: sortedSymbols,
    interfaceItems: uniqueItems,
    skeleton,
    docs: extractPyDocs(src, triples),
    imports: extractImports(noComments),
  };
}
