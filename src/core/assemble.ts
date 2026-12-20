import fs from 'node:fs';
import path from 'node:path';
import { freshnessLine } from './freshness.js';
import { summaryBody, summaryResponsibility } from './summary.js';
import type { Manifest } from './types.js';

/** Project name from package.json "name", falling back to the directory name. */
export function detectProjectName(root: string): string {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const name = (parsed as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim()) return name.trim();
    }
  } catch {
    // No readable package.json: fall back to the directory name.
  }
  return path.basename(root) || 'project';
}

export const DEFAULT_GOAL = '（未指定项目目标；可在 PROJECT.md 的 pstate:goal 标记间修改，或在 init 时填写）';
export const DEFAULT_DONE = '（未指定验证命令）';

export function extractMarked(content: string | null, tag: string): string | null {
  if (!content) return null;
  const re = new RegExp(`<!--\\s*pstate:${tag}:start\\s*-->\\n?([\\s\\S]*?)\\n?<!--\\s*pstate:${tag}:end\\s*-->`);
  const match = re.exec(content);
  return match ? (match[1] ?? '').trim() : null;
}

export function extractGoalFromProject(projectMarkdown: string | null): string | null {
  const goal = extractMarked(projectMarkdown, 'goal');
  return goal && goal.trim() ? goal.trim() : null;
}

export function extractDoneFromState(stateMarkdown: string | null): string {
  const done = extractMarked(stateMarkdown, 'done');
  if (!done || done.startsWith('（未指定')) return '';
  return done.trim();
}

export interface AssembleProjectOptions {
  projectName: string;
  goal: string;
  manifest: Manifest;
  /** module key -> summary markdown */
  summaries: Record<string, string>;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function sourceLabel(module: Manifest['modules'][string]): string {
  const base =
    module.source === 'placeholder'
      ? 'placeholder（未探索）'
      : module.source === 'skeleton'
        ? 'skeleton（待补充）'
        : module.source;
  return module.stale ? `${base} ⚠ stale` : base;
}

/** Deterministic assembly of PROJECT.md from manifest + cached summaries. No LLM. */
export function assembleProject(options: AssembleProjectOptions): string {
  const { projectName, goal, manifest, summaries } = options;
  const moduleKeys = Object.keys(manifest.modules).sort();
  const fileCount = Object.keys(manifest.files).length;
  const baselineLabel = manifest.baseline.commit
    ? `commit ${manifest.baseline.commit.slice(0, 7)}`
    : '工作区快照';

  const lines: string[] = [
    '# PROJECT.md — 项目总述',
    '',
    '> 由 pstate 自动拼装（确定性，不经模型）。请勿手工编辑本文件；项目目标写在 pstate:goal 标记之间，任务进度写入 STATE.md。',
    `> 项目：${projectName} ｜ 基线：${baselineLabel} ｜ 状态时间：${manifest.baseline.capturedAt}`,
    '',
    '## 项目目标',
    '<!-- pstate:goal:start -->',
    goal.trim() || DEFAULT_GOAL,
    '<!-- pstate:goal:end -->',
    '',
    '## 架构概览',
    '',
    `- 模块数：${moduleKeys.length} ｜ 纳入文件：${fileCount}`,
    '',
    '| 模块 | 文件数 | 摘要来源 | 符号数 | 摘要 |',
    '| --- | ---: | --- | ---: | --- |',
  ];

  const filesPerModule: Record<string, number> = {};
  for (const file of Object.values(manifest.files)) {
    filesPerModule[file.module] = (filesPerModule[file.module] ?? 0) + 1;
  }

  for (const key of moduleKeys) {
    const record = manifest.modules[key]!;
    const summary = summaries[key] ?? '';
    const responsibility = summary ? summaryResponsibility(summary) : '（摘要缺失）';
    lines.push(
      `| \`${escapeCell(key)}\` | ${filesPerModule[key] ?? 0} | ${escapeCell(sourceLabel(record))} | ${record.symbols.length} | ${escapeCell(responsibility)} |`,
    );
  }
  if (!moduleKeys.length) {
    lines.push('| （无模块） | 0 | — | 0 | — |');
  }

  lines.push('', '## 模块摘要', '');
  if (!moduleKeys.length) {
    lines.push('（暂无模块摘要）', '');
  }
  for (const key of moduleKeys) {
    const record = manifest.modules[key]!;
    const summary = summaries[key];
    lines.push(`### 模块 \`${key}\``);
    if (summary) {
      lines.push(summaryBody(summary));
    } else {
      lines.push(`- 摘要文件缺失：\`${record.summaryFile}\``);
    }
    lines.push('');
  }

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export interface AssembleStateOptions {
  manifest: Manifest;
  doneCriteria: string;
  now: Date;
}

/** Deterministic assembly of STATE.md. Freshness line is always on top. */
export function assembleState(options: AssembleStateOptions): string {
  const { manifest, doneCriteria, now } = options;
  const fresh = freshnessLine(manifest.baseline, now, 0, 0);
  const current = manifest.task.current?.trim() || '（未指定）';
  const next = manifest.task.next?.trim() || '（无）';
  const done = doneCriteria.trim() || DEFAULT_DONE;

  return [
    '# STATE.md — 当前状态',
    '',
    `> 新鲜度：${fresh}`,
    '',
    '## 当前任务',
    '<!-- pstate:current:start -->',
    current,
    '<!-- pstate:current:end -->',
    '',
    '## 下一步',
    '<!-- pstate:next:start -->',
    next,
    '<!-- pstate:next:end -->',
    '',
    '## 怎么算完成（验证命令）',
    '<!-- pstate:done:start -->',
    done,
    '<!-- pstate:done:end -->',
    '',
    '## 接手',
    '运行 `pstate resume` 获取接手简报（≤300 行）；代码变化后运行 `pstate sync` 更新本文件与 PROJECT.md。',
    '',
  ].join('\n');
}
