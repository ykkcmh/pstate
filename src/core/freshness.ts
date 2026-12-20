function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Human-friendly time label used in freshness lines, e.g. 刚刚 / 今天 16:40 / 昨天 / 3 天前. */
export function formatWhen(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso || '未知时间';
  const diff = now.getTime() - date.getTime();
  if (diff < 60_000) return '刚刚';
  const dayDiff = Math.floor((startOfLocalDay(now) - startOfLocalDay(date)) / 86_400_000);
  if (dayDiff <= 0) return `今天 ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (dayDiff === 1) return '昨天';
  if (dayDiff < 7) return `${dayDiff} 天前`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export type FreshnessLevel = 'fresh' | 'facts-behind' | 'stale';

export function freshnessLine(
  baseline: { commit: string | null; capturedAt: string },
  now: Date,
  changedCount: number,
  taskRelatedCount: number,
): string {
  const target = baseline.commit ? `commit ${baseline.commit.slice(0, 7)}` : '工作区快照';
  return `覆盖到 ${target}（${formatWhen(baseline.capturedAt, now)}）；此后 ${changedCount} 个文件变化，其中 ${taskRelatedCount} 个涉及当前任务模块。`;
}
