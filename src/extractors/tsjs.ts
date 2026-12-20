import type { ExtractedSkeleton } from '../core/types.js';

export const TSJS_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
]);

const CONTROL_WORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'new', 'await', 'yield',
  'super', 'this', 'typeof', 'void', 'delete', 'throw', 'case', 'do', 'else', 'import',
  'export', 'with', 'try', 'finally', 'class', 'const', 'let', 'var',
]);

const REGEX_PRECEDING_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case',
  'do', 'else', 'yield', 'await',
]);

interface JsScan {
  masked: string;
  noComments: string;
  error: string | null;
}

/**
 * Lightweight JS/TS lexer:
 *  - `masked` blanks comments, strings, template literals and regex literals (same length).
 *  - `noComments` blanks only comments (strings stay, so signatures/docs can be read).
 *  - validates bracket balance so obviously broken files can fall back to plain text.
 */
export function scanJs(input: string): JsScan {
  const src = input.replace(/\r\n?/g, '\n');
  const len = src.length;
  const masked = src.split('');
  const noComments = src.split('');
  const stack: Array<{ ch: string; idx: number }> = [];
  let i = 0;
  let lastToken = '';
  let error: string | null = null;

  const blank = (arr: string[], from: number, to: number): void => {
    for (let k = from; k < to; k += 1) {
      if (arr[k] !== '\n') arr[k] = ' ';
    }
  };
  const isWordChar = (ch: string): boolean => /[\w$]/.test(ch);
  const closingFor: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

  while (i < len && !error) {
    const ch = src[i] as string;
    const next = src[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      let end = src.indexOf('\n', i + 2);
      if (end === -1) end = len;
      blank(masked, i, end);
      blank(noComments, i, end);
      i = end;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      let end = src.indexOf('*/', i + 2);
      if (end === -1) {
        error = 'unterminated block comment';
        break;
      }
      end += 2;
      blank(masked, i, end);
      blank(noComments, i, end);
      i = end;
      continue;
    }
    // String literal
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const c = src[j] as string;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '\n') {
          error = 'unterminated string literal';
          break;
        }
        if (c === ch) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        if (!error) error = 'unterminated string literal';
        break;
      }
      blank(masked, i, j);
      i = j;
      lastToken = 'literal';
      continue;
    }
    // Template literal (whole literal treated as an operand; ${...} is not inspected)
    if (ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const c = src[j] as string;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '`') {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        error = 'unterminated template literal';
        break;
      }
      blank(masked, i, j);
      i = j;
      lastToken = 'literal';
      continue;
    }
    // Regex literal vs division
    if (ch === '/') {
      const canBeRegex =
        lastToken === '' ||
        lastToken === 'literal' ||
        /^[(,=:[!&|?{};~+\-*%^<>]$/.test(lastToken) ||
        REGEX_PRECEDING_WORDS.has(lastToken);
      if (canBeRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const c = src[j] as string;
          if (c === '\n') break;
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (!closed) {
          error = 'unterminated regular expression literal';
          break;
        }
        while (j < len && /[a-z]/i.test(src[j] as string)) j += 1;
        blank(masked, i, j);
        i = j;
        lastToken = 'literal';
        continue;
      }
      lastToken = '/';
      i += 1;
      continue;
    }
    // Brackets
    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push({ ch, idx: i });
      lastToken = ch;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop();
      if (!top || closingFor[top.ch] !== ch) {
        error = `unbalanced "${ch}" at offset ${i}`;
        break;
      }
      lastToken = ch;
      i += 1;
      continue;
    }
    // Identifiers / keywords
    if (isWordChar(ch)) {
      let j = i + 1;
      while (j < len && isWordChar(src[j] as string)) j += 1;
      lastToken = src.slice(i, j);
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) lastToken = ch;
    i += 1;
  }

  if (!error && stack.length > 0) {
    error = `unclosed "${stack[stack.length - 1]!.ch}" at offset ${stack[stack.length - 1]!.idx}`;
  }
  return { masked: masked.join(''), noComments: noComments.join(''), error };
}

export function normalizeSignature(input: string): string {
  return input
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)/g, ')')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s*:\s*/g, ': ')
    .replace(/\s*;\s*/g, '; ')
    .replace(/\s*\{\s*$/g, '')
    .replace(/\s*(?<![=!<>])=(?!=|>)\s*/g, ' = ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Find `=>` after a parameter list, without crossing the initializer's end. */
function findArrowAfterParen(masked: string, from: number): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = from; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}') {
      if (paren === 0 && bracket === 0 && brace === 0) return -1;
      brace -= 1;
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === '=' && masked[i + 1] === '>') return i;
      if (ch === ';' || ch === ',' || ch === '\n') return -1;
    }
  }
  return -1;
}

function computeBraceDepth(masked: string): number[] {
  const depth = new Array<number>(masked.length);
  let d = 0;
  for (let i = 0; i < masked.length; i += 1) {
    depth[i] = d;
    const ch = masked[i];
    if (ch === '{') d += 1;
    else if (ch === '}') d -= 1;
  }
  return depth;
}

/** First `{` or `;` outside parentheses/brackets, starting at `from`. */
function findHeaderEnd(masked: string, from: number): { end: number; next: number } {
  let paren = 0;
  let bracket = 0;
  for (let i = from; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (paren === 0 && bracket === 0) {
      if (ch === '{') return { end: i, next: i + 1 };
      if (ch === ';') return { end: i, next: i + 1 };
    }
  }
  return { end: masked.length, next: masked.length };
}

function findMatchingParen(masked: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return masked.length;
}

function findClosingBrace(masked: string, depthAt: number[], openIdx: number): number {
  const target = depthAt[openIdx]! + 1;
  for (let i = openIdx + 1; i < masked.length; i += 1) {
    if (masked[i] === '}' && depthAt[i] === target) return i;
  }
  return masked.length;
}

function skipWs(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i] as string)) i += 1;
  return i;
}

interface ExportResult {
  items: string[];
  symbols: string[];
  kind: string;
}

function analyzeExport(start: number, noComments: string, masked: string, depthAt: number[]): ExportResult | null {
  const rest = noComments.slice(start);

  // export [default] [declare] [async] function name(...)
  const fn = /^export\s+(default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^;{}()]*>)?\s*\(/.exec(rest);
  if (fn) {
    const header = findHeaderEnd(masked, start);
    const item = normalizeSignature(noComments.slice(start, header.end));
    return { items: [item], symbols: [fn[2] ?? 'default'], kind: 'function' };
  }

  // export class Name
  const cls = /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(rest);
  if (cls) {
    const name = cls[1]!;
    const header = findHeaderEnd(masked, start);
    const items = [normalizeSignature(noComments.slice(start, header.end))];
    const openBrace = masked[header.end] === '{' ? header.end : -1;
    if (openBrace >= 0) {
      const closeBrace = findClosingBrace(masked, depthAt, openBrace);
      const innerDepth = depthAt[openBrace]! + 1;
      // Walk line by line through the class body; public methods at inner depth.
      let lineStart = openBrace + 1;
      while (lineStart < closeBrace) {
        let lineEnd = masked.indexOf('\n', lineStart);
        if (lineEnd === -1 || lineEnd > closeBrace) lineEnd = closeBrace;
        const maskedLine = masked.slice(lineStart, lineEnd);
        const firstRel = maskedLine.search(/\S/);
        if (firstRel >= 0) {
          const absStart = lineStart + firstRel;
          if (depthAt[absStart] === innerDepth) {
            const line = noComments.slice(absStart, lineEnd).trim();
            if (!line.startsWith('@') && !line.startsWith('*') && !line.startsWith('//')) {
              const mm = /^((?:(?:public|private|protected|static|override|abstract|declare|async|get|set|readonly)\s+)*)(#?[A-Za-z_$][\w$]*)\s*(?:<[^;{}()]*>)?\s*\(/.exec(line);
              if (mm) {
                const modifiers = mm[1] ?? '';
                const methodName = mm[2]!;
                const hidden = /\b(private|protected)\b/.test(modifiers) || methodName.startsWith('#');
                if (!hidden && !CONTROL_WORDS.has(methodName)) {
                  const mh = findHeaderEnd(masked, absStart);
                  const methodHeader = normalizeSignature(noComments.slice(absStart, mh.end));
                  items.push(`${name}.${methodHeader}`);
                }
              }
            }
          }
        }
        lineStart = lineEnd + 1;
      }
    }
    return { items, symbols: [name], kind: 'class' };
  }

  // export interface Name
  const iface = /^export\s+(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(rest);
  if (iface) {
    const header = findHeaderEnd(masked, start);
    return { items: [normalizeSignature(noComments.slice(start, header.end))], symbols: [iface[1]!], kind: 'interface' };
  }

  // export type Name = ...
  const typeAlias = /^export\s+(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(rest);
  if (typeAlias) {
    let depth = 0;
    let end = -1;
    for (let i = start; i < masked.length; i += 1) {
      const ch = masked[i];
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
      else if (depth === 0 && (ch === ';' || ch === '\n')) {
        end = i;
        break;
      }
    }
    if (end === -1) end = masked.length;
    const item = normalizeSignature(noComments.slice(start, end)).slice(0, 600);
    return { items: [item], symbols: [typeAlias[1]!], kind: 'type' };
  }

  // export enum Name
  const en = /^export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(rest);
  if (en) {
    const header = findHeaderEnd(masked, start);
    return { items: [normalizeSignature(noComments.slice(start, header.end))], symbols: [en[1]!], kind: 'enum' };
  }

  // export { a, b as c } [from '...']
  const reExport = /^export\s+(?:type\s+)?\{([^}]*)\}/.exec(rest);
  if (reExport) {
    const symbols: string[] = [];
    for (const part of (reExport[1] ?? '').split(',')) {
      const cleaned = part.trim().replace(/^type\s+/, '');
      if (!cleaned) continue;
      const asMatch = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      const exported = asMatch ? asMatch[1]! : cleaned;
      if (/^[A-Za-z_$][\w$]*$/.test(exported)) symbols.push(exported);
    }
    let end = start + reExport[0].length;
    const tail = /^\s*from\s*(['"])([^'"]+)\1/.exec(noComments.slice(end));
    if (tail) end += tail[0].length;
    const item = normalizeSignature(noComments.slice(start, end));
    return { items: [item], symbols, kind: 're-export' };
  }

  // export * [as ns] from '...'
  const star = /^export\s+\*\s*(?:as\s+([A-Za-z_$][\w$]*)\s*)?from\s*(['"])([^'"]+)\2/.exec(rest);
  if (star) {
    const item = normalizeSignature(noComments.slice(start, start + star[0].length));
    return { items: [item], symbols: star[1] ? [star[1]] : [], kind: 'star-export' };
  }

  // export [declare] const|let|var name...
  const variable = /^export\s+(?:declare\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(rest);
  if (variable) {
    const name = variable[2]!;
    let cursor = start + variable[0].length;
    let typeText = '';
    let eqIdx = -1;
    let semiIdx = -1;
    let depth = 0;
    for (let i = cursor; i < masked.length; i += 1) {
      const ch = masked[i];
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) break; // end of containing block
        depth -= 1;
      } else if (depth === 0) {
        if (ch === ':' && eqIdx === -1 && !typeText && masked.slice(cursor, i).trim() === '') {
          const colonIdx = i;
          // Scan for the top-level `=` that starts the initializer (ignore `=>`).
          let j = i + 1;
          let d2 = 0;
          let foundEq = -1;
          for (; j < masked.length; j += 1) {
            const c2 = masked[j];
            if (c2 === '(' || c2 === '[' || c2 === '{') d2 += 1;
            else if (c2 === ')' || c2 === ']' || c2 === '}') {
              if (d2 === 0) break;
              d2 -= 1;
            } else if (d2 === 0 && c2 === '=' && masked[j + 1] !== '>' && masked[j - 1] !== '=' && masked[j - 1] !== '!' && masked[j - 1] !== '<' && masked[j - 1] !== '>') {
              foundEq = j;
              break;
            } else if (d2 === 0 && (c2 === ';' || c2 === '\n')) {
              break;
            }
          }
          const typeEnd = foundEq >= 0 ? foundEq : j;
          typeText = normalizeSignature(noComments.slice(colonIdx + 1, typeEnd));
          eqIdx = foundEq;
          semiIdx = j;
          break;
        }
        if (ch === '=' && masked[i + 1] !== '>' && masked[i - 1] !== '=' && masked[i - 1] !== '!' && masked[i - 1] !== '<' && masked[i - 1] !== '>') {
          eqIdx = i;
          break;
        }
        if (ch === ';' || ch === '\n') {
          semiIdx = i;
          break;
        }
      }
    }
    void cursor;
    void semiIdx;

    let item = `export ${variable[1]} ${name}${typeText ? `: ${typeText}` : ''}`;
    if (eqIdx >= 0) {
      const rhsStart = skipWs(noComments, eqIdx + 1);
      // function expression
      const fnExpr = /^(?:async\s+)?function\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*(?:<[^;{}()]*>)?\s*\(/.exec(noComments.slice(rhsStart));
      if (fnExpr) {
        const parenPos = rhsStart + fnExpr[0].lastIndexOf('(');
        const close = findMatchingParen(masked, parenPos);
        const header = findHeaderEnd(masked, close + 1);
        const sig = normalizeSignature(noComments.slice(parenPos, header.end));
        item = `export ${variable[1]} ${name}${sig}`;
      } else {
        const arrowParen = /^(?:async\s+)?(?:<[^;{}()]*>\s*)?\(/.exec(noComments.slice(rhsStart));
        const arrowSingle = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(noComments.slice(rhsStart));
        if (arrowParen) {
          const parenPos = rhsStart + arrowParen[0].lastIndexOf('(');
          const close = findMatchingParen(masked, parenPos);
          const arrowIdx = findArrowAfterParen(masked, close + 1);
          if (arrowIdx >= 0) {
            const sig = normalizeSignature(noComments.slice(parenPos, arrowIdx));
            if (sig.includes('(') && sig.endsWith(')') || sig.includes('):')) {
              item = `export ${variable[1]} ${name}${sig}`;
            }
          }
        } else if (arrowSingle) {
          item = `export ${variable[1]} ${name}(${arrowSingle[1]!})`;
        }
      }
    }
    return { items: [normalizeSignature(item)], symbols: [name], kind: 'variable' };
  }

  return null;
}

function addCommonJsExports(masked: string, noComments: string, items: Set<string>, symbols: Set<string>): void {
  const depthAt = computeBraceDepth(masked);

  // module.exports = { a, b: c }
  const objectRe = /module\.exports\s*=\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = objectRe.exec(masked))) {
    if (depthAt[match.index] !== 0) continue;
    const open = masked.indexOf('{', match.index);
    const close = findClosingBrace(masked, depthAt, open);
    const body = noComments.slice(open + 1, close);
    for (const rawPart of body.split(',')) {
      const part = rawPart.trim();
      if (!part) continue;
      const key = /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(part)?.[1];
      if (key) {
        symbols.add(key);
        items.add(`export ${key}`);
      }
    }
  }

  // module.exports.name = ...
  const namedRe = /module\.exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((match = namedRe.exec(masked))) {
    if (depthAt[match.index] !== 0) continue;
    const name = match[1]!;
    symbols.add(name);
    items.add(`export ${name}`);
  }

  // exports.name = ... (skip the `exports.x` inside `module.exports.x`)
  const shortRe = /(^|[^.\w$])exports\.([A-Za-z_$][\w$]*)\s*=/g;
  while ((match = shortRe.exec(masked))) {
    const namePos = match.index + match[0].indexOf('exports');
    if (depthAt[namePos] !== 0) continue;
    const name = match[2]!;
    symbols.add(name);
    items.add(`export ${name}`);
  }

  // module.exports = function name(...) / arrow
  const defaultRe = /module\.exports\s*=\s*(?:async\s+)?(?:function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^;{}()]*>)?\s*\(|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/g;
  while ((match = defaultRe.exec(masked))) {
    if (depthAt[match.index] !== 0) continue;
    const name = match[1];
    if (name) {
      symbols.add(name);
      items.add(`export default function ${name}`);
    } else {
      symbols.add('default');
      items.add('export default');
    }
  }
}

function extractRoutesAndEnv(noComments: string, items: Set<string>): void {
  const routeCall = /(?:^|[^\w$.])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|options|head|all|use)\s*\(\s*(['"`])([^'"`\n]+)\3/g;
  let m: RegExpExecArray | null;
  while ((m = routeCall.exec(noComments))) {
    const receiver = m[1]!;
    const last = receiver.split('.').pop() ?? receiver;
    const method = m[2]!;
    const pathValue = m[4]!;
    if (method === 'use') continue;
    if (!/(app|router|server|api|routes?|fastify|hono|express|gateway)$/i.test(last)) continue;
    if (!pathValue.startsWith('/') && !pathValue.startsWith('*')) continue;
    items.add(`route ${method.toUpperCase()} ${pathValue}`);
  }
  const chained = /(?:^|[^\w$.])((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\.\s*route\s*\(\s*(['"`])([^'"`\n]+)\2\s*\)\s*\.\s*(get|post|put|patch|delete|options|head|all)\s*\(/g;
  while ((m = chained.exec(noComments))) {
    const last = (m[1]!.split('.').pop() ?? '');
    if (!/(app|router|server|api|routes?|fastify|hono|express|gateway)$/i.test(last)) continue;
    items.add(`route ${m[4]!.toUpperCase()} ${m[3]!}`);
  }

  const envPatterns = [
    /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /process\.env\[\s*['"]([^'"]+)['"]\s*\]/g,
    /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g,
    /Deno\.env\.get\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of envPatterns) {
    while ((m = re.exec(noComments))) items.add(`env ${m[1]!}`);
  }
}

function extractImports(noComments: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\bimport\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(noComments))) found.add(m[1]!);
  }
  return [...found].sort();
}

function cleanDocBlock(raw: string): string {
  return raw
    .replace(/^\/\*\*?/, '')
    .replace(/\*\/$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*(\*|\/\/)\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractJsDocs(src: string): string[] {
  const docs: string[] = [];
  const seen = new Set<string>();
  const push = (text: string): void => {
    const cleaned = text.trim();
    if (cleaned.length < 12) return;
    if (seen.has(cleaned)) return;
    seen.add(cleaned);
    docs.push(cleaned.slice(0, 800));
  };

  // Leading comments at the top of the file.
  const leading = /^\s*((?:\/\*[\s\S]*?\*\/|\/\/[^\n]*\n?)+)/.exec(src);
  if (leading) {
    const raw = leading[1]!;
    const blockComments = raw.match(/\/\*[\s\S]*?\*\//g) ?? [];
    for (const block of blockComments) push(cleanDocBlock(block));
    const lineComments = raw.match(/^\/\/[^\n]*/gm) ?? [];
    if (lineComments.length) push(lineComments.map((l) => l.replace(/^\/\/\s?/, '')).join(' '));
  }
  // JSDoc blocks anywhere.
  const jsdocRe = /\/\*\*[\s\S]*?\*\//g;
  let m: RegExpExecArray | null;
  let count = 0;
  while ((m = jsdocRe.exec(src)) && count < 24) {
    const before = src.slice(Math.max(0, m.index - 80), m.index);
    if (before.trim() === '') continue; // already captured as leading comment
    push(cleanDocBlock(m[0]));
    count += 1;
  }
  return docs;
}

function plainResult(filePath: string): ExtractedSkeleton {
  return { ok: false, symbols: [], interfaceItems: [], skeleton: '', docs: [], imports: [] };
}

export function extractJsTs(filePath: string, content: string): ExtractedSkeleton {
  const src = content.replace(/\r\n?/g, '\n');
  const scan = scanJs(src);
  if (scan.error) return plainResult(filePath);
  const { masked, noComments } = scan;
  const depthAt = computeBraceDepth(masked);

  const items = new Set<string>();
  const symbols = new Set<string>();
  const seenExportPositions = new Set<number>();

  const exportRe = /\bexport\b/g;
  let m: RegExpExecArray | null;
  while ((m = exportRe.exec(masked))) {
    const pos = m.index;
    if (seenExportPositions.has(pos)) continue;
    seenExportPositions.add(pos);
    if (depthAt[pos] !== 0) continue;
    const prev: string = pos > 0 ? (masked[pos - 1] ?? '') : '';
    if (prev && /[\w$]/.test(prev)) continue;
    // `obj.export` / `{ export: 1 }` style member access is not a declaration.
    if (/[.:]/.test(prev)) continue;
    const result = analyzeExport(pos, noComments, masked, depthAt);
    if (!result) continue;
    for (const item of result.items) {
      const cleaned = item.trim();
      if (cleaned) items.add(cleaned);
    }
    for (const symbol of result.symbols) if (symbol) symbols.add(symbol);
  }

  addCommonJsExports(masked, noComments, items, symbols);
  extractRoutesAndEnv(noComments, items);

  const sortedItems = [...items].sort();
  const sortedSymbols = [...symbols].sort();
  const header = `// skeleton: ${filePath}`;
  const skeleton = sortedItems.length
    ? `${header}\n${sortedItems.join('\n')}`
    : `${header}\n// (no exported symbols or interface entries)`;

  return {
    ok: true,
    symbols: sortedSymbols,
    interfaceItems: sortedItems,
    skeleton,
    docs: extractJsDocs(src),
    imports: extractImports(noComments),
  };
}
