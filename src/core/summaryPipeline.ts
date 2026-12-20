import fs from 'node:fs';
import { PstateError } from './errors.js';
import { isLlmConfigured } from './config.js';
import {
  SUMMARY_SCHEMA,
  SUMMARY_SYSTEM_PROMPT,
  OpenAiClient,
  estimatePromptTokens,
  packModuleBatches,
  parseLlmSummaries,
  responseTokens,
  type LlmClient,
  type LlmRequest,
} from './llm.js';
import { readSummary, summaryAbsPath } from './manifest.js';
import type { StatePaths } from './paths.js';
import { summaryFileForModule } from './paths.js';
import {
  harvestFields,
  renderSummary,
  skeletonFields,
  validateSummarySymbols,
} from './summary.js';
import type {
  ModuleMaterial,
  ModuleRecord,
  ModuleSource,
  PstateConfig,
  SummaryFields,
} from './types.js';

export interface GenerateSummariesOptions {
  paths: StatePaths;
  config: PstateConfig;
  materials: ModuleMaterial[];
  existingModules?: Record<string, ModuleRecord>;
  /** null/undefined means no LLM is available: use harvest-or-skeleton only. */
  llm?: LlmClient | null;
  now: Date;
  /** Default true. When false, cached summaries with matching inputHash are regenerated. */
  reuseCache?: boolean;
}

export interface GeneratedSummary {
  module: string;
  inputHash: string;
  /** Actual module symbols (stored in manifest). */
  symbols: string[];
  source: ModuleSource;
  stale: boolean;
  explored: boolean;
  updatedAt: string;
  summaryText: string;
  action: 'cached' | 'harvest' | 'llm' | 'skeleton';
}

export interface GenerateSummariesResult {
  generated: Record<string, GeneratedSummary>;
  llmCalls: number;
  tokensUsed: number;
  warnings: string[];
}

export function createLlmClient(config: PstateConfig): LlmClient | null {
  if (!isLlmConfigured(config)) return null;
  return new OpenAiClient({
    baseUrl: config.llm.baseUrl!,
    apiKey: config.llm.apiKey!,
    model: config.llm.model!,
  });
}

function skeletonFallback(material: ModuleMaterial, now: Date): GeneratedSummary {
  const fields = skeletonFields(material.symbols);
  return {
    module: material.module,
    inputHash: material.inputHash,
    symbols: material.symbols,
    source: 'skeleton',
    stale: false,
    explored: false,
    updatedAt: now.toISOString(),
    summaryText: renderSummary(material.module, fields),
    action: 'skeleton',
  };
}

function markStaleFromText(
  moduleKey: string,
  text: string,
  actualSymbols: string[],
): boolean {
  const check = validateSummarySymbols(text, actualSymbols);
  void moduleKey;
  return check.stale;
}

/**
 * Harvest -> LLM (batched) -> skeleton fallback, with inputHash cache reuse.
 * Pure with respect to disk except reading cached summary files; callers write.
 */
export async function generateSummaries(
  options: GenerateSummariesOptions,
  llmOverride?: LlmClient | null,
): Promise<GenerateSummariesResult> {
  const { paths, config, materials, existingModules, now } = options;
  const reuseCache = options.reuseCache !== false;
  const llm = llmOverride === undefined ? (options.llm ?? null) : llmOverride;
  const generated: Record<string, GeneratedSummary> = {};
  const warnings: string[] = [];
  let llmCalls = 0;
  let tokensUsed = 0;

  const pending: ModuleMaterial[] = [];

  for (const material of [...materials].sort((a, b) => (a.module < b.module ? -1 : 1))) {
    const existing = existingModules?.[material.module];
    // A skeleton placeholder is never served from cache when an LLM is available:
    // it may now be upgraded. (No-change syncs never reach this function, so the
    // zero-LLM-on-no-change rule is preserved.)
    const cacheable = existing && !(existing.source === 'skeleton' && llm);
    if (reuseCache && cacheable && existing.inputHash === material.inputHash) {
      const cachedText = readSummary(paths, existing.summaryFile);
      if (cachedText !== null) {
        generated[material.module] = {
          module: material.module,
          inputHash: material.inputHash,
          symbols: material.symbols,
          source: existing.source,
          stale: markStaleFromText(material.module, cachedText, material.symbols),
          explored: existing.explored,
          updatedAt: existing.updatedAt,
          summaryText: cachedText,
          action: 'cached',
        };
        continue;
      }
    }

    if (material.harvest.sufficient) {
      const fields = harvestFields(material.symbols, material.harvest);
      const summaryText = renderSummary(material.module, fields);
      generated[material.module] = {
        module: material.module,
        inputHash: material.inputHash,
        symbols: material.symbols,
        source: 'harvest',
        stale: markStaleFromText(material.module, summaryText, material.symbols),
        explored: true,
        updatedAt: now.toISOString(),
        summaryText,
        action: 'harvest',
      };
      continue;
    }

    pending.push(material);
  }

  if (!pending.length) {
    return { generated, llmCalls, tokensUsed, warnings };
  }

  if (!llm) {
    for (const material of pending) {
      generated[material.module] = skeletonFallback(material, now);
    }
    return { generated, llmCalls, tokensUsed, warnings };
  }

  const batches = packModuleBatches(pending, {
    maxInputTokens: config.llm.maxInputTokens,
    includeHarvest: config.llm.includeHarvest,
  });
  const batchedModules = new Set(batches.flatMap((batch) => batch.materials.map((m) => m.module)));
  for (const material of pending) {
    if (!batchedModules.has(material.module)) {
      warnings.push(
        `模块 ${material.module} 的骨架超出单次输入上限（llm.maxInputTokens=${config.llm.maxInputTokens}），已降级为骨架占位；可调大上限后重试。`,
      );
      generated[material.module] = skeletonFallback(material, now);
    }
  }

  for (const batch of batches) {
    llmCalls += 1;
    const request: LlmRequest = {
      model: config.llm.model ?? 'mock',
      system: SUMMARY_SYSTEM_PROMPT,
      user: batch.user,
      schema: SUMMARY_SCHEMA,
      maxInputTokens: config.llm.maxInputTokens,
      maxOutputTokens: Math.min(4000, 300 + 180 * batch.materials.length),
    };
    if (estimatePromptTokens(request.system, request.user) > config.llm.maxInputTokens) {
      // Should be unreachable because packing enforces the limit; never send an oversized request.
      warnings.push('内部错误：批量请求超过 llm.maxInputTokens，已跳过并降级为骨架占位。');
      for (const material of batch.materials) generated[material.module] = skeletonFallback(material, now);
      continue;
    }

    let content: string | null = null;
    try {
      const response = await llm.complete(request);
      tokensUsed += responseTokens(request, response);
      content = response.content;
    } catch (error) {
      warnings.push(
        `LLM 调用失败（${(error as Error).message}）；本批 ${batch.materials.length} 个模块已降级为骨架占位。请检查网络与 PSTATE_BASE_URL/PSTATE_API_KEY/PSTATE_MODEL，或去掉 --no-llm 后重试 \`pstate sync\`。`,
      );
    }

    if (content === null) {
      for (const material of batch.materials) generated[material.module] = skeletonFallback(material, now);
      continue;
    }

    let parsed: Map<string, SummaryFields>;
    try {
      parsed = parseLlmSummaries(content);
    } catch (error) {
      warnings.push(
        `LLM 输出不符合结构化模板（${(error as Error).message}）；本批 ${batch.materials.length} 个模块已降级为骨架占位。`,
      );
      for (const material of batch.materials) generated[material.module] = skeletonFallback(material, now);
      continue;
    }

    for (const material of batch.materials) {
      const fields = parsed.get(material.module);
      if (!fields) {
        warnings.push(`LLM 输出缺少模块 ${material.module}，已降级为骨架占位。`);
        generated[material.module] = skeletonFallback(material, now);
        continue;
      }
      const normalized: SummaryFields = {
        responsibility: fields.responsibility.trim() || '（未提供职责说明）',
        interface: fields.interface.trim(),
        dependencies: fields.dependencies.trim(),
        notes: fields.notes.trim(),
        symbols: fields.symbols,
      };
      const summaryText = renderSummary(material.module, normalized);
      const check = validateSummarySymbols(summaryText, material.symbols);
      if (check.missing.length) {
        warnings.push(
          `模块 ${material.module} 的 LLM 摘要声称了当前骨架中不存在的符号（${check.missing.join(', ')}），已标记 stale；运行 \`pstate sync\` 会在内容变化时重建。`,
        );
      }
      generated[material.module] = {
        module: material.module,
        inputHash: material.inputHash,
        symbols: material.symbols,
        source: 'llm',
        stale: check.stale,
        explored: true,
        updatedAt: now.toISOString(),
        summaryText,
        action: 'llm',
      };
    }
  }

  return { generated, llmCalls, tokensUsed, warnings };
}

/** Persist generated summaries that were not served from cache. */
export function writeGeneratedSummaries(paths: StatePaths, result: GenerateSummariesResult): number {
  let written = 0;
  for (const item of Object.values(result.generated)) {
    if (item.action === 'cached') continue;
    const summaryFile = summaryFileForModule(item.module);
    fs.mkdirSync(paths.modulesDir, { recursive: true });
    fs.writeFileSync(summaryAbsPath(paths, summaryFile), item.summaryText.endsWith('\n') ? item.summaryText : `${item.summaryText}\n`, 'utf8');
    written += 1;
  }
  return written;
}

/** Build the manifest module record for a generated summary. */
export function moduleRecordForSummary(item: GeneratedSummary): ModuleRecord {
  return {
    summaryFile: summaryFileForModule(item.module),
    inputHash: item.inputHash,
    symbols: item.symbols,
    source: item.source,
    stale: item.stale,
    explored: item.explored,
    updatedAt: item.updatedAt,
  };
}

export function assertStateInitialized(paths: StatePaths): void {
  if (!fs.existsSync(paths.manifest)) {
    throw new PstateError(
      `No pstate state found at ${paths.stateDir}.`,
      'Run `pstate init` first, or check the "dir" setting in .pstaterc.json.',
    );
  }
}
