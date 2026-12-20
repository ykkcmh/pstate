import type { HarvestResult, SummaryFields } from './types.js';
import { harvestResponsibility } from './harvest.js';

export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function clipLine(value: string, max = 400): string {
  const cleaned = oneLine(value);
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).trim()}…` : cleaned;
}

/** Canonical summary format (SPEC §8). */
export function renderSummary(moduleKey: string, fields: SummaryFields): string {
  const responsibility = clipLine(fields.responsibility) || '（未提供）';
  const interfaceText = clipLine(fields.interface) || '（无导出符号）';
  const dependencies = clipLine(fields.dependencies);
  const notes = clipLine(fields.notes);
  const symbols = [...new Set(fields.symbols.map((s) => s.trim()).filter(Boolean))];
  const lines = [
    `## 模块 ${moduleKey}`,
    `- 职责：${responsibility}`,
    `- 对外接口：${interfaceText}`,
  ];
  if (dependencies) lines.push(`- 关键依赖：${dependencies}`);
  if (notes) lines.push(`- 注意事项：${notes}`);
  lines.push(`<!-- symbols: ${symbols.join(', ')} -->`);
  return `${lines.join('\n')}\n`;
}

export function formatSymbolsForInterface(symbols: string[], max = 16): string {
  const unique = [...new Set(symbols)];
  if (!unique.length) return '';
  const head = unique.slice(0, max).join(', ');
  return unique.length > max ? `${head}, …(+${unique.length - max})` : head;
}

export function harvestFields(symbols: string[], harvest: HarvestResult): SummaryFields {
  const deps = harvest.imports.slice(0, 8).join(', ');
  const moreDeps = harvest.imports.length > 8 ? `${deps ? ', ' : ''}…(+${harvest.imports.length - 8})` : '';
  const coveragePct = Math.round(harvest.coverage * 100);
  return {
    responsibility: harvestResponsibility(harvest),
    interface: formatSymbolsForInterface(symbols),
    dependencies: `${deps}${moreDeps}`,
    notes: `由注释/README 自动收割（符号覆盖 ${coveragePct}%），未核对实现细节`,
    symbols: [...new Set(symbols)].sort(),
  };
}

export function skeletonFields(symbols: string[]): SummaryFields {
  const unique = [...new Set(symbols)].sort();
  return {
    responsibility: '待补充：暂无足够注释/README，且未调用 LLM（骨架占位）',
    interface: formatSymbolsForInterface(unique),
    dependencies: '',
    notes: '待补充；配置 LLM 后运行 `pstate sync`，或等待该模块下次语义变更时重建',
    symbols: unique,
  };
}

export function placeholderFields(symbols: string[], fileCount: number): SummaryFields {
  const unique = [...new Set(symbols)].sort();
  return {
    responsibility: `未探索，约 ${fileCount} 文件（未生成摘要）`,
    interface: formatSymbolsForInterface(unique),
    dependencies: '',
    notes: '待补充；init 仅采样入口点与 churn 热点模块',
    symbols: unique,
  };
}

export interface ParsedSummary {
  module: string | null;
  fields: SummaryFields;
  claimedSymbols: string[];
}

export function parseSummary(text: string): ParsedSummary {
  const moduleMatch = /^##\s*模块\s+(.+?)\s*$/m.exec(text);
  const field = (label: string): string => {
    const re = new RegExp(`^[-*]\\s*${label}[：:]\\s*(.*)$`, 'm');
    return re.exec(text)?.[1]?.trim() ?? '';
  };
  const claimedSymbols = extractClaimedSymbols(text);
  return {
    module: moduleMatch?.[1]?.trim() ?? null,
    fields: {
      responsibility: field('职责'),
      interface: field('对外接口'),
      dependencies: field('关键依赖'),
      notes: field('注意事项'),
      symbols: claimedSymbols,
    },
    claimedSymbols,
  };
}

/** Symbols the summary claims via the mandatory HTML comment. */
export function extractClaimedSymbols(text: string): string[] {
  const match = /<!--\s*symbols:\s*(.*?)\s*-->/s.exec(text);
  if (!match) return [];
  return (match[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function hasSymbolsComment(text: string): boolean {
  return /<!--\s*symbols:[\s\S]*?-->/.test(text);
}

export function validateSummarySymbols(
  summaryText: string,
  actualSymbols: string[],
): { stale: boolean; claimed: string[]; missing: string[] } {
  const actual = new Set(actualSymbols);
  const claimed = extractClaimedSymbols(summaryText);
  const missing = claimed.filter((symbol) => !actual.has(symbol));
  return { stale: missing.length > 0, claimed, missing };
}

export function summaryResponsibility(summaryText: string): string {
  return oneLine(parseSummary(summaryText).fields.responsibility);
}

/** Summary body without the leading `## 模块 ...` heading, for embedding in PROJECT.md. */
export function summaryBody(summaryText: string): string {
  return summaryText.replace(/^##\s*模块\s+.*\n?/, '').trim();
}
