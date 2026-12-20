export interface SyncBill {
  filesChanged: number;
  modulesUpdated: number;
  llmCalls: number;
  tokensUsed: number;
  fullRereadTokens: number;
  savedPercent: number;
}

export function computeSavedPercent(fullRereadTokens: number, tokensUsed: number): number {
  if (fullRereadTokens <= 0) return tokensUsed > 0 ? 0 : 100;
  const raw = (1 - tokensUsed / fullRereadTokens) * 100;
  return Math.max(0, Math.min(100, raw));
}

export function savedTokensThisRun(fullRereadTokens: number, tokensUsed: number): number {
  return Math.max(0, fullRereadTokens - tokensUsed);
}

/** Compact human token formatting used in the bill, e.g. 6800 -> "6.8k", 1200000 -> "1.2M". */
export function formatCompactTokens(tokens: number): string {
  const value = Math.max(0, Math.round(tokens));
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** The two-line cost bill printed at the end of every sync (SPEC §12). */
export function formatBill(bill: SyncBill): string {
  const callWord = bill.llmCalls === 1 ? 'call' : 'calls';
  return [
    `pstate sync: ${bill.filesChanged} files changed, ${bill.modulesUpdated} modules semantically updated,`,
    `LLM: ${bill.llmCalls} ${callWord}, ~${formatCompactTokens(bill.tokensUsed)} tokens. Full re-read estimate: ~${formatCompactTokens(bill.fullRereadTokens)} tokens. Saved ≈ ${bill.savedPercent.toFixed(1)}%.`,
  ].join('\n');
}
