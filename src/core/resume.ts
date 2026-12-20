import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_DONE,
  DEFAULT_GOAL,
  detectProjectName,
  extractDoneFromState,
  extractGoalFromProject,
} from './assemble.js';
import { detectChanges } from './changes.js';
import { loadConfig } from './config.js';
import { freshnessLine, type FreshnessLevel } from './freshness.js';
import { buildIgnoreContext, isIgnoredPath } from './files.js';
import { gitUncommittedFiles, isGitRepo } from './git.js';
import { readManifest, readSummary, readTextIfExists } from './manifest.js';
import { moduleKeyForFile, statePaths } from './paths.js';
import { summaryBody, summaryResponsibility } from './summary.js';
import type { Manifest, PstateConfig } from './types.js';

export interface ResumeOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  config?: PstateConfig;
  maxBriefLines?: number;
  now?: () => Date;
}

export interface TestClue {
  relPath: string;
  uncommitted: boolean;
  changedSinceBaseline: boolean;
  markers: string[];
}

export interface ModuleRelevance {
  module: string;
  score: number;
  direct: boolean;
  hits: string[];
  proximityTo: string | null;
}

export interface ResumeResult {
  level: FreshnessLevel;
  freshnessLine: string;
  changedCount: number;
  taskRelatedCount: number;
  changedPaths: string[];
  taskModules: string[];
  relatedModules: ModuleRelevance[];
  uncommittedFiles: string[];
  testClues: TestClue[];
  brief: string;
  briefLines: number;
  printPrompt: string;
  printLines: number;
}

const LATIN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'your', 'our', 'are', 'was', 'were',
  'has', 'have', 'not', 'but', 'all', 'any', 'can', 'will', 'should', 'need', 'make', 'run', 'use',
  'using', 'via', 'per', 'test', 'tests', 'spec', 'specs', 'fix', 'fixing', 'add', 'adding', 'update',
  'implement', 'complete', 'finish', 'done', 'next', 'current', 'code', 'file', 'files', 'function',
  'feature', 'part', 'half', 'todo', 'task', 'project', 'work', 'working', 'still', 'one', 'two', 'and',
]);

const CJK_STOPWORDS = new Set([
  '功能', '一个', '这个', '那个', '当前', '正在', '进行', '完成', '实现', '需要', '可以', '使用',
  '项目', '任务', '代码', '文件', '模块', '测试', '修复', '继续', '剩下', '已完', '做完', '一半',
  '怎么', '通过', '以及', '相关', '问题', '处理', '支持', '增加', '删除', '修改', '更新', '我们',
  '你们', '他们', '然后', '同时', '已经', '还是', '没有', '不是', '就是', '什么', '为什',
  '运行', '执行', '待补', '补充', '用例', '失败',
]);

/**
 * Tiny static bilingual bridge so a Chinese task description ("登录") can hit
 * English identifiers/summaries ("login"). Still keyword matching, no embeddings.
 */
const CJK_LATIN_ALIASES: Record<string, string[]> = {
  登录: ['login', 'signin', 'auth'],
  登出: ['logout', 'signout'],
  注销: ['logout'],
  注册: ['register', 'signup'],
  认证: ['auth', 'authenticate'],
  授权: ['auth', 'authorize', 'permission'],
  权限: ['permission', 'role', 'acl'],
  用户: ['user', 'account'],
  账号: ['account', 'user'],
  订单: ['order'],
  支付: ['pay', 'payment', 'checkout'],
  按钮: ['button'],
  页面: ['page', 'view'],
  路由: ['route', 'router'],
  接口: ['api', 'endpoint'],
  数据库: ['database', 'db'],
  缓存: ['cache'],
  配置: ['config', 'settings'],
  上传: ['upload'],
  下载: ['download'],
  搜索: ['search', 'query'],
  通知: ['notify', 'notification'],
  消息: ['message'],
  邮件: ['email', 'mail'],
  日志: ['log', 'logger'],
  会话: ['session'],
  令牌: ['token'],
  密码: ['password'],
  表单: ['form'],
  校验: ['validate', 'validation'],
  错误: ['error'],
  同步: ['sync'],
  账单: ['bill', 'cost'],
  预算: ['budget'],
  成本: ['cost'],
  摘要: ['summary'],
  简报: ['brief', 'resume'],
  扫描: ['scan'],
  解析: ['parse'],
  骨架: ['skeleton'],
  增量: ['incremental'],
  部署: ['deploy', 'deployment'],
  服务: ['service'],
  组件: ['component'],
  状态: ['status', 'state'],
  列表: ['list'],
  详情: ['detail'],
  数据: ['data'],
  模型: ['model'],
};

export interface TaskKeywords {
  latin: string[];
  cjk: string[];
}

function splitCamel(token: string): string[] {
  return token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean);
}

/** Extract v0.1 keyword set (no embeddings): Latin identifiers + Chinese bigrams. */
export function extractTaskKeywords(taskText: string): TaskKeywords {
  const latin = new Set<string>();
  const cjk = new Set<string>();
  for (const raw of taskText.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? []) {
    const lower = raw.toLowerCase();
    if (lower.length >= 2 && !LATIN_STOPWORDS.has(lower)) latin.add(lower);
    for (const part of splitCamel(raw)) {
      const p = part.toLowerCase();
      if (p.length >= 2 && !LATIN_STOPWORDS.has(p)) latin.add(p);
    }
  }
  for (const seq of taskText.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (seq.length === 2) {
      if (!CJK_STOPWORDS.has(seq)) cjk.add(seq);
      continue;
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      const bigram = seq.slice(i, i + 2);
      if (!CJK_STOPWORDS.has(bigram)) cjk.add(bigram);
    }
  }
  for (const kw of cjk) {
    for (const alias of CJK_LATIN_ALIASES[kw] ?? []) {
      if (!LATIN_STOPWORDS.has(alias)) latin.add(alias);
    }
  }
  return { latin: [...latin].sort(), cjk: [...cjk].sort() };
}

function moduleSegments(moduleKey: string): string[] {
  return moduleKey
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter(Boolean);
}

function modulePathHit(moduleKey: string, keywords: TaskKeywords): string[] {
  const segments = moduleSegments(moduleKey);
  const hits: string[] = [];
  for (const kw of keywords.latin) {
    if (segments.some((seg) => seg === kw || (kw.length >= 3 && seg.includes(kw)))) hits.push(kw);
  }
  const lower = moduleKey.toLowerCase();
  for (const kw of keywords.cjk) {
    if (lower.includes(kw)) hits.push(kw);
  }
  return hits;
}

/** Leaf (module's own name) path hit: ancestor folders alone do not make a module direct. */
function moduleLeafHit(moduleKey: string, keywords: TaskKeywords): string[] {
  const slash = moduleKey.lastIndexOf('/');
  const leaf = (slash < 0 ? moduleKey : moduleKey.slice(slash + 1)).toLowerCase();
  const segments = moduleSegments(leaf);
  const hits: string[] = [];
  for (const kw of keywords.latin) {
    if (segments.some((seg) => seg === kw || (kw.length >= 3 && seg.includes(kw)))) hits.push(kw);
  }
  for (const kw of keywords.cjk) {
    if (leaf.includes(kw)) hits.push(kw);
  }
  return hits;
}

function asciiWordHit(textLower: string, keyword: string): boolean {
  const re = new RegExp(`(^|[^a-z0-9_$])${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^a-z0-9_$])`, 'i');
  return re.test(textLower);
}

function summaryHit(textLower: string, keywords: TaskKeywords): string[] {
  const hits: string[] = [];
  for (const kw of keywords.latin) if (asciiWordHit(textLower, kw)) hits.push(kw);
  for (const kw of keywords.cjk) if (textLower.includes(kw)) hits.push(kw);
  return hits;
}

function symbolHits(symbols: string[], keywords: TaskKeywords): string[] {
  const hits: string[] = [];
  const lowerSymbols = symbols.map((s) => s.toLowerCase());
  for (const kw of keywords.latin) {
    if (lowerSymbols.some((s) => s === kw || (kw.length >= 3 && s.includes(kw)))) hits.push(kw);
  }
  for (const kw of keywords.cjk) {
    if (lowerSymbols.some((s) => s.includes(kw))) hits.push(kw);
  }
  return hits;
}

function posixDirname(moduleKey: string): string {
  const idx = moduleKey.lastIndexOf('/');
  return idx < 0 ? '.' : moduleKey.slice(0, idx);
}

/**
 * v0.1 relevance ranking: keyword matching against module path, symbols and
 * summary, plus same-directory proximity (meaningful shared parent / nested
 * modules). No embeddings, no vector store.
 */
export function rankModulesForTask(
  manifest: Manifest,
  summaries: Record<string, string>,
  taskText: string,
): ModuleRelevance[] {
  const keywords = extractTaskKeywords(taskText);
  if (!keywords.latin.length && !keywords.cjk.length) return [];
  const moduleKeys = Object.keys(manifest.modules).sort();
  const directInfo = new Map<string, { hits: string[]; score: number }>();

  for (const key of moduleKeys) {
    const record = manifest.modules[key]!;
    const summaryText = summaryBody(summaries[key] ?? '');
    const lower = summaryText.toLowerCase();
    const p = modulePathHit(key, keywords);
    const s = symbolHits(record.symbols, keywords);
    const t = summaryHit(lower, keywords);
    const hits = [...new Set([...p, ...s, ...t])];
    const leafHit = moduleLeafHit(key, keywords).length > 0;
    const evidence = s.length * 3 + t.length * 2;
    // A parent folder such as packages/auth only contributes path weight when the
    // module is already direct (leaf name, symbol or summary evidence).
    const score = leafHit || evidence > 0 ? p.length * 4 + evidence : 0;
    if (score > 0) directInfo.set(key, { hits, score });
  }

  const directKeys = [...directInfo.keys()].sort();
  const results: ModuleRelevance[] = [];
  for (const key of moduleKeys) {
    const direct = directInfo.get(key);
    if (direct) {
      results.push({ module: key, score: direct.score, direct: true, hits: direct.hits, proximityTo: null });
      continue;
    }
    let proximityTo: string | null = null;
    for (const dk of directKeys) {
      if (key.startsWith(`${dk}/`) || dk.startsWith(`${key}/`)) {
        proximityTo = dk;
        break;
      }
      const parent = posixDirname(key);
      const directParent = posixDirname(dk);
      if (parent === directParent && parent.split('/').filter(Boolean).length >= 2) {
        proximityTo = dk;
        break;
      }
    }
    if (proximityTo) {
      results.push({ module: key, score: 0.5, direct: false, hits: [], proximityTo });
    }
  }
  results.sort((a, b) => b.score - a.score || (a.direct === b.direct ? 0 : a.direct ? -1 : 1) || (a.module < b.module ? -1 : 1));
  return results;
}

export function isTestPath(relPath: string): boolean {
  const p = relPath.replace(/\\/g, '/');
  if (/(^|\/)(__tests__|tests?|spec|specs)\//i.test(p)) return true;
  if (/\.(test|spec)\.[^/]+$/i.test(p)) return true;
  if (/(^|\/)test_[^/]+\.py$/i.test(p) || /_test\.py$/i.test(p)) return true;
  return false;
}

function detectTestMarkers(absPath: string): string[] {
  let content = '';
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 512 * 1024) return [];
    content = fs.readFileSync(absPath, 'utf8');
  } catch {
    return [];
  }
  const markers: string[] = [];
  if (/\.only\s*\(|\bfit\s*\(|\bfdescribe\s*\(/.test(content)) markers.push('only 聚焦标记');
  if (/\.failing\s*\(|@pytest\.mark\.xfail|\bxdescribe\s*\(/.test(content)) markers.push('failing/xfail 标记');
  if (/\.skip\s*\(|@pytest\.mark\.skip|\bxit\s*\(/.test(content)) markers.push('skip 标记');
  return markers;
}

function compact(value: string, max = 160): string {
  const s = value.replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function limitLines(lines: string[], maxLines: number, note: string): string[] {
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, Math.max(0, maxLines - 1)), note];
}

function buildPrintPrompt(params: {
  stateDir: string;
  freshness: string;
  level: FreshnessLevel;
  current: string;
  next: string;
  done: string;
  goal: string;
}): string {
  const lines = [
    '你是接手本项目的 AI Agent。按以下顺序开始，不要重新通读整个仓库：',
    '',
    `1. 先读 \`${params.stateDir}/STATE.md\`，确认当前任务、下一步与验证命令。`,
    `2. 读接手简报：运行 \`pstate resume\`（已运行过则直接读其输出）。`,
    `3. 新鲜度：${params.freshness}`,
    params.level === 'fresh'
      ? '   - 基线是新鲜的，可直接按简报继续。'
      : '   - 基线不是 fresh：先运行 `pstate sync`，再运行 `pstate resume` 重新获取简报（工具不会自动同步）。',
    `4. 项目目标：${compact(params.goal, 180)}`,
    `5. 当前任务：${compact(params.current, 180)}`,
    `6. 下一步：${compact(params.next, 180)}`,
    `7. 完成标准（先运行它确认基线）：\`${compact(params.done, 180)}\`；若未指定，先向用户确认验证命令。`,
    '8. 只打开简报「任务相关模块」列出的文件；其余模块只查一行索引，不要全量扫描。',
    '9. 若简报列出「失败测试线索」，先运行验证命令复现，再按「下一步」修复。',
    '10. 修改代码后手动运行 `pstate sync`；不要修改 PROJECT.md 的自动区块，不要删除 history/。',
    '11. 全部完成后运行 `pstate summarize` 归档检查点并清理已完成事项。',
    '',
    '约束：不执行破坏性 git 操作；不把 .env / 密钥 / 凭据文件内容发送给任何模型；以小增量修改并用验证命令自证。',
  ];
  return `${limitLines(lines, 30, '（启动提示已截断）').join('\n')}\n`;
}

export function buildResume(options: ResumeOptions = {}): ResumeResult {
  const root = path.resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfig(root, env);
  const paths = statePaths(root, config);
  const manifest: Manifest = readManifest(paths);
  const now = options.now ? options.now() : new Date();
  const projectText = readTextIfExists(paths.project);
  const stateText = readTextIfExists(paths.state);
  const goal = extractGoalFromProject(projectText) ?? DEFAULT_GOAL;
  const done = extractDoneFromState(stateText);
  const projectName = detectProjectName(root);
  const ctx = buildIgnoreContext(root, config);

  const changes = detectChanges({ root, config, manifest });
  const changedPaths = changes.changedPaths;

  const summaries: Record<string, string> = {};
  for (const key of Object.keys(manifest.modules).sort()) {
    const text = readSummary(paths, manifest.modules[key]!.summaryFile);
    if (text !== null) summaries[key] = text;
  }

  const taskText = [manifest.task.current ?? '', manifest.task.next ?? ''].join('\n');
  const ranked = rankModulesForTask(manifest, summaries, taskText);
  const related = ranked.filter((r) => r.score > 0);
  const relatedKeys = new Set(related.map((r) => r.module));
  // Only direct keyword hits count as "current task modules" for freshness; proximity
  // modules are a presentation aid and must not turn unrelated edits into stale.
  const directKeys = new Set(ranked.filter((r) => r.direct).map((r) => r.module));
  const keywords = extractTaskKeywords(taskText);

  const moduleOfChanged = (relPath: string): string =>
    changes.fileUpdates[relPath]?.module ?? manifest.files[relPath]?.module ?? moduleKeyForFile(relPath, config.moduleDepth);

  const changedModules = changedPaths.map(moduleOfChanged);
  const taskRelatedChanged = changedPaths.filter((relPath, idx) => {
    const moduleKey = changedModules[idx]!;
    if (directKeys.has(moduleKey)) return true;
    if (manifest.modules[moduleKey]) return false;
    return moduleLeafHit(moduleKey, keywords).length > 0; // brand-new module matching the task
  });
  const taskRelatedCount = taskRelatedChanged.length;
  const changedCount = changedPaths.length;
  const level: FreshnessLevel = changedCount === 0 ? 'fresh' : taskRelatedCount > 0 ? 'stale' : 'facts-behind';
  const freshLine = freshnessLine(manifest.baseline, now, changedCount, taskRelatedCount);

  // Uncommitted files (information only; never modified).
  const git = isGitRepo(root);
  let uncommittedFiles: string[] = [];
  if (git) {
    uncommittedFiles = gitUncommittedFiles(root).filter((rel) => !isIgnoredPath(rel, ctx, false));
  }

  const testSet = new Set<string>();
  for (const rel of [...uncommittedFiles, ...changedPaths]) if (isTestPath(rel)) testSet.add(rel);
  const testClues: TestClue[] = [...testSet].sort().slice(0, 12).map((relPath) => ({
    relPath,
    uncommitted: uncommittedFiles.includes(relPath),
    changedSinceBaseline: changedPaths.includes(relPath),
    markers: detectTestMarkers(path.join(root, ...relPath.split('/'))),
  }));

  const maxBriefLines = Math.max(1, Math.min(options.maxBriefLines ?? config.resume.briefMaxLines, 100_000));
  const current = manifest.task.current?.trim() || '（未指定）';
  const next = manifest.task.next?.trim() || '（无）';
  const doneText = done.trim() || DEFAULT_DONE;

  const lines: string[] = [];
  lines.push(`# 接手简报 — ${projectName}`);
  lines.push('');
  lines.push(`> 新鲜度：${freshLine}`);
  if (level === 'stale') {
    lines.push('> ⚠ 状态已过期：上述变化涉及当前任务模块。请先运行 `pstate sync`，再运行 `pstate resume`（本工具不会自动执行）。');
  } else if (level === 'facts-behind') {
    lines.push('> 提示：有非当前任务模块的改动；可运行 `pstate sync` 刷新总述，不阻断接手当前任务。');
  }
  lines.push('');
  lines.push('## 项目目标');
  lines.push(goal);
  lines.push('');
  lines.push('## 当前任务与进度');
  lines.push(`- 当前任务：${current}`);
  lines.push(`- 下一步：${next}`);
  lines.push(`- 怎么算完成：${doneText}`);
  lines.push('');

  // Uncommitted + failing-test clues
  lines.push('## 接手提示');
  if (git) {
    if (uncommittedFiles.length) {
      const shown = uncommittedFiles.slice(0, 10).join(', ');
      const more = uncommittedFiles.length > 10 ? ` 等 ${uncommittedFiles.length} 个` : '';
      lines.push(`- 未提交改动：检测到 ${uncommittedFiles.length} 个未提交文件（${shown}${more}）。这些改动保留在工作区；先运行验证命令，再决定是否提交。`);
    } else {
      lines.push('- 未提交改动：无（Git 工作区干净）。');
    }
  } else {
    lines.push('- 未提交改动：非 Git 项目，不适用；以当前工作区文件为准。');
  }
  if (testClues.length) {
    lines.push('- 失败测试线索（未运行测试，仅静态线索）：');
    for (const clue of testClues) {
      const tags: string[] = [];
      if (clue.uncommitted) tags.push('未提交');
      if (clue.changedSinceBaseline) tags.push('自上次同步有变化');
      if (clue.markers.length) tags.push(clue.markers.join('、'));
      lines.push(`  - \`${clue.relPath}\`（${tags.join('；') || '测试文件'}）`);
    }
    lines.push(`  先运行验证命令 \`${compact(doneText, 120)}\` 复现失败，再按「下一步」处理。`);
  } else if (taskRelatedCount > 0 && /失败|fail|failing|broken|报错/i.test(taskText)) {
    lines.push('- 失败测试线索：当前任务/下一步提到失败，但未发现测试文件改动；请直接运行验证命令复现。');
  }
  lines.push('');

  // Related module summaries
  const maxExpanded = 8;
  const expanded = related.slice(0, maxExpanded);
  lines.push(`## 任务相关模块（${related.length}）`);
  if (!related.length) {
    lines.push('（未匹配到任务相关模块；请查看 PROJECT.md 的模块索引，或把任务描述写得更具体。）');
    lines.push('');
  }
  for (const rel of expanded) {
    const record = manifest.modules[rel.module]!;
    const summary = summaries[rel.module] ?? '';
    const why = rel.direct
      ? `关键词命中：${rel.hits.slice(0, 6).join(', ')}`
      : `同目录/嵌套邻近：${rel.proximityTo}`;
    const staleNote = record.stale
      ? '；⚠ stale：摘要声称的符号与当前骨架不一致，先运行 `pstate sync`'
      : '';
    lines.push(`### 模块 \`${rel.module}\`（${why}；来源 ${record.source}${staleNote}）`);
    if (summary) lines.push(summaryBody(summary));
    else lines.push(`- 摘要文件缺失（${record.summaryFile}）`);
    lines.push('');
  }
  if (related.length > expanded.length) {
    lines.push(`> 另有 ${related.length - expanded.length} 个相关模块未展开，见 PROJECT.md。`);
    lines.push('');
  }

  // One-line index of unrelated modules
  const unrelated = Object.keys(manifest.modules).sort().filter((key) => !relatedKeys.has(key));
  lines.push(`## 其他模块一行索引（${unrelated.length}）`);
  if (!unrelated.length) {
    lines.push('（无）');
  } else {
    for (const key of unrelated) {
      const record = manifest.modules[key]!;
      const summary = summaries[key] ?? '';
      const responsibility = summary ? summaryResponsibility(summary) : '（摘要缺失）';
      const files = Object.values(manifest.files).filter((f) => f.module === key).length;
      lines.push(`- \`${key}\`（${files} 文件；${record.source}${record.stale ? '；stale' : ''}）：${responsibility}`);
    }
  }
  lines.push('');

  // Flatten multi-line entries (summary bodies) before enforcing a physical line cap.
  const physicalLines = lines.flatMap((line) => line.split('\n'));
  const truncated = limitLines(
    physicalLines,
    maxBriefLines,
    `> …简报已按 resume.briefMaxLines=${maxBriefLines} 截断，其余内容见 ${config.dir}/PROJECT.md。`,
  );
  // Drop trailing blank lines, keep one final newline.
  while (truncated.length && truncated[truncated.length - 1] === '') truncated.pop();
  const brief = `${truncated.join('\n')}\n`;

  const printPrompt = buildPrintPrompt({
    stateDir: config.dir,
    freshness: freshLine,
    level,
    current,
    next,
    done: doneText,
    goal,
  });

  return {
    level,
    freshnessLine: freshLine,
    changedCount,
    taskRelatedCount,
    changedPaths,
    taskModules: related.map((r) => r.module),
    relatedModules: related,
    uncommittedFiles,
    testClues,
    brief,
    briefLines: brief.split('\n').length - (brief.endsWith('\n') ? 1 : 0),
    printPrompt,
    printLines: printPrompt.split('\n').length - (printPrompt.endsWith('\n') ? 1 : 0),
  };
}
