import type { ModuleMaterial, SummaryFields } from './types.js';
import { clipHarvestTexts } from './harvest.js';

export interface LlmRequest {
  model: string;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  maxInputTokens: number;
  maxOutputTokens: number;
}

export interface LlmResponse {
  content: string;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmResponse>;
}

export interface LlmClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class LlmRequestError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'LlmRequestError';
    this.status = status;
  }
}

export const SUMMARY_SYSTEM_PROMPT = [
  '你是 pstate 的模块摘要器，只能依据用户消息提供的骨架(skeleton)、导出符号(symbols)、依赖(imports)与收割材料(harvest)写摘要。',
  '不得编造未提供的文件、行为或符号。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释，字段必须完全符合给定 JSON schema。',
  'summaries 必须为输入中的每个 module 各返回一条，module 字段原样返回。',
  'responsibility：一句中文职责，最多 60 字，以“待补充”开头表示材料不足。',
  'interface：对外接口，逗号分隔，可带简短参数名；只能提及骨架或符号中出现的名字。',
  'dependencies：关键依赖，逗号分隔；没有就给空字符串。',
  'notes：最多两条注意事项，用“；”分隔；没有就给空字符串。',
  'symbols：本摘要声称覆盖的导出符号，只能从该模块的 symbols 数组中选择，不得新增。',
].join('\n');

export const SUMMARY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summaries'],
  properties: {
    summaries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['module', 'responsibility', 'interface', 'dependencies', 'notes', 'symbols'],
        properties: {
          module: { type: 'string' },
          responsibility: { type: 'string' },
          interface: { type: 'string' },
          dependencies: { type: 'string' },
          notes: { type: 'string' },
          symbols: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
};

/**
 * Token estimator for request packing. ASCII is ~4 chars/token; non-ASCII
 * (Chinese docs, README prose) is counted conservatively as 1 token/char.
 * Full-reread estimates elsewhere use chars / 4 as specified.
 */
export function estimateInputTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.codePointAt(0)! > 0x7f) nonAscii += 1;
    else ascii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

const MESSAGE_OVERHEAD_TOKENS = 16;
const WRAPPER_TOKENS = 12;

export function estimatePromptTokens(system: string, user: string): number {
  return estimateInputTokens(system) + estimateInputTokens(user) + MESSAGE_OVERHEAD_TOKENS;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n// …(truncated)';
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - marker.length)}${marker}`;
}

interface PromptModulePayload {
  module: string;
  symbols: string[];
  imports: string[];
  skeleton: string;
  harvest?: Array<{ source: string; text: string }>;
}

function makePayload(
  material: ModuleMaterial,
  includeHarvest: boolean,
  skeletonChars: number,
  harvestClipped = true,
): PromptModulePayload {
  const symbols = material.symbols.slice(0, 80);
  if (material.symbols.length > 80) symbols.push(`…(+${material.symbols.length - 80})`);
  const payload: PromptModulePayload = {
    module: material.module,
    symbols,
    imports: material.harvest.imports.slice(0, 24),
    skeleton: truncateText(material.skeleton, skeletonChars),
  };
  if (includeHarvest) {
    const texts = harvestClipped
      ? clipHarvestTexts(material.harvest.texts)
      : material.harvest.texts.map((t) => ({ source: t.source, text: t.text }));
    if (texts.length) payload.harvest = texts;
  }
  return payload;
}

/** Largest payload for one module that fits maxPayloadTokens (binary search on skeleton length). */
export function boundedPayload(
  material: ModuleMaterial,
  includeHarvest: boolean,
  maxPayloadTokens: number,
): PromptModulePayload | null {
  const minimal = makePayload(material, includeHarvest, 0, false);
  minimal.skeleton = '';
  if (includeHarvest) {
    const noHarvest: PromptModulePayload = { ...minimal };
    delete noHarvest.harvest;
    if (estimateInputTokens(JSON.stringify(noHarvest)) > maxPayloadTokens) {
      // Even symbols/imports alone do not fit; keep a stub as a last resort.
      return { module: material.module, symbols: material.symbols.slice(0, 8), imports: [], skeleton: '' };
    }
    delete minimal.harvest;
    const withHarvest = makePayload(material, includeHarvest, 0, true);
    if (estimateInputTokens(JSON.stringify(withHarvest)) <= maxPayloadTokens) {
      return fitSkeleton(withHarvest, material, maxPayloadTokens);
    }
    return fitSkeleton(noHarvest, material, maxPayloadTokens);
  }
  return fitSkeleton(minimal, material, maxPayloadTokens);
}

function fitSkeleton(
  base: PromptModulePayload,
  material: ModuleMaterial,
  maxPayloadTokens: number,
): PromptModulePayload {
  if (estimateInputTokens(JSON.stringify(base)) > maxPayloadTokens) {
    // Harvest + metadata alone do not fit; drop harvest and shrink metadata.
    const stripped: PromptModulePayload = {
      module: material.module,
      symbols: material.symbols.slice(0, 8),
      imports: material.harvest.imports.slice(0, 8),
      skeleton: '',
    };
    base = stripped;
  }
  if (estimateInputTokens(JSON.stringify(base)) >= maxPayloadTokens) return base;
  let lo = 0;
  let hi = material.skeleton.length;
  let best = base;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate: PromptModulePayload = { ...base, skeleton: truncateText(material.skeleton, mid) };
    if (estimateInputTokens(JSON.stringify(candidate)) <= maxPayloadTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function estimateSingleModuleCallTokens(material: ModuleMaterial, includeHarvest: boolean): number {
  const sysTokens = estimateInputTokens(SUMMARY_SYSTEM_PROMPT) + MESSAGE_OVERHEAD_TOKENS + WRAPPER_TOKENS;
  const fullPayload = makePayload(material, includeHarvest, material.skeleton.length, true);
  return sysTokens + estimateInputTokens(JSON.stringify(fullPayload)) + 2;
}

export interface BuiltBatch {
  materials: ModuleMaterial[];
  payloads: PromptModulePayload[];
  user: string;
  estimatedInputTokens: number;
}

/**
 * First-fit-decreasing bin packing of modules into LLM calls.
 * Every built batch is verified to stay within maxInputTokens.
 */
export function packModuleBatches(
  materials: ModuleMaterial[],
  options: { maxInputTokens: number; includeHarvest: boolean },
): BuiltBatch[] {
  if (!materials.length) return [];
  const sysTokens = estimateInputTokens(SUMMARY_SYSTEM_PROMPT);
  const capacityForPayloads = options.maxInputTokens - sysTokens - MESSAGE_OVERHEAD_TOKENS - WRAPPER_TOKENS;
  if (capacityForPayloads < 24) return [];
  const moduleBudget = capacityForPayloads - 2; // per-item comma + JSON overhead

  interface Item {
    material: ModuleMaterial;
    payload: PromptModulePayload;
    weight: number;
  }
  const items: Item[] = [];
  for (const material of materials) {
    const payload = boundedPayload(material, options.includeHarvest, moduleBudget);
    if (!payload) continue;
    const weight = estimateInputTokens(JSON.stringify(payload)) + 2;
    items.push({ material, payload, weight });
  }
  // First-fit decreasing: big modules first, deterministic tie-break by module key.
  items.sort((a, b) => b.weight - a.weight || (a.material.module < b.material.module ? -1 : 1));

  interface Bin {
    items: Item[];
    weight: number;
  }
  const bins: Bin[] = [];
  for (const item of items) {
    if (item.weight > capacityForPayloads) continue;
    let placed = false;
    for (const bin of bins) {
      if (bin.weight + item.weight <= capacityForPayloads) {
        bin.items.push(item);
        bin.weight += item.weight;
        placed = true;
        break;
      }
    }
    if (!placed) bins.push({ items: [item], weight: item.weight });
  }

  // Keep module order deterministic inside a batch.
  const batches: BuiltBatch[] = [];
  for (const bin of bins) {
    bin.items.sort((a, b) => (a.material.module < b.material.module ? -1 : 1));
    let payloads = bin.items.map((item) => item.payload);
    let user = JSON.stringify({ modules: payloads });
    // Defensive trim: the estimate above should already fit, but never exceed the hard limit.
    let guard = 0;
    while (
      estimatePromptTokens(SUMMARY_SYSTEM_PROMPT, user) > options.maxInputTokens &&
      guard < 6 &&
      payloads.length > 0
    ) {
      guard += 1;
      payloads = payloads.map((p) => ({
        ...p,
        skeleton: p.skeleton.length > 80 ? truncateText(p.skeleton, Math.floor(p.skeleton.length * 0.6)) : '',
        harvest: p.harvest ? p.harvest.map((h) => ({ ...h, text: h.text.slice(0, Math.max(20, Math.floor(h.text.length * 0.6))) })) : undefined,
      }));
      user = JSON.stringify({ modules: payloads });
    }
    if (estimatePromptTokens(SUMMARY_SYSTEM_PROMPT, user) > options.maxInputTokens) continue;
    batches.push({
      materials: bin.items.map((item) => item.material),
      payloads,
      user,
      estimatedInputTokens: estimatePromptTokens(SUMMARY_SYSTEM_PROMPT, user),
    });
  }
  return batches;
}

export interface ParsedLlmSummary {
  module: string;
  fields: SummaryFields;
}

/** Parse structured LLM output strictly; throws on malformed JSON/shape. */
export function parseLlmSummaries(content: string): Map<string, SummaryFields> {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`LLM output is not valid JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { summaries?: unknown }).summaries)) {
    throw new Error('LLM output does not match the required schema (missing summaries[])');
  }
  const result = new Map<string, SummaryFields>();
  for (const raw of (parsed as { summaries: unknown[] }).summaries) {
    if (!raw || typeof raw !== 'object') throw new Error('LLM output item is not an object');
    const item = raw as Record<string, unknown>;
    const moduleName = item.module;
    if (typeof moduleName !== 'string' || !moduleName) throw new Error('LLM output item is missing module');
    if (result.has(moduleName)) continue;
    const str = (value: unknown): string => (typeof value === 'string' ? value : '');
    if (!Array.isArray(item.symbols)) throw new Error(`LLM output for ${moduleName} is missing symbols[]`);
    const symbols = item.symbols.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter(Boolean);
    result.set(moduleName, {
      responsibility: str(item.responsibility),
      interface: str(item.interface),
      dependencies: str(item.dependencies),
      notes: str(item.notes),
      symbols,
    });
  }
  return result;
}

export function responseTokens(request: LlmRequest, response: LlmResponse): number {
  if (typeof response.totalTokens === 'number' && Number.isFinite(response.totalTokens) && response.totalTokens > 0) {
    return Math.round(response.totalTokens);
  }
  const prompt = response.promptTokens ?? estimatePromptTokens(request.system, request.user);
  const completion = response.completionTokens ?? estimateInputTokens(response.content);
  return Math.round(prompt + completion);
}

/** OpenAI-compatible /chat/completions client with structured output. */
export class OpenAiClient implements LlmClient {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: LlmClientOptions) {
    const base = options.baseUrl.replace(/\/+$/, '');
    this.endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          max_tokens: request.maxOutputTokens,
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: request.user },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'pstate_summaries',
              strict: true,
              schema: request.schema,
            },
          },
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new LlmRequestError(`LLM request failed: ${(error as Error).message}`);
    }
    const raw = await res.text();
    if (!res.ok) {
      const snippet = raw.replace(/\s+/g, ' ').slice(0, 240);
      throw new LlmRequestError(`LLM request failed with HTTP ${res.status}: ${snippet}`, res.status);
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new LlmRequestError('LLM endpoint returned a non-JSON HTTP body');
    }
    const root = data as {
      choices?: Array<{ message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const content = root.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new LlmRequestError('LLM response has no message.content string');
    }
    const usage = root.usage;
    return {
      content,
      promptTokens: typeof usage?.prompt_tokens === 'number' ? usage.prompt_tokens : undefined,
      completionTokens: typeof usage?.completion_tokens === 'number' ? usage.completion_tokens : undefined,
      totalTokens: typeof usage?.total_tokens === 'number' ? usage.total_tokens : undefined,
    };
  }
}
