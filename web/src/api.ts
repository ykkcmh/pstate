import type {
  ConfigResponse,
  ConfigValues,
  HistorySnapshot,
  InitResult,
  LlmTestResponse,
  ModuleItem,
  Overview,
  SummarizeResult,
  SyncPreview,
  SyncResult,
} from './types';

export class ApiError extends Error {
  hint?: string;
  status: number;

  constructor(message: string, hint?: string, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.hint = hint;
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers: {
        'content-type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
  } catch (error) {
    throw new ApiError(`无法连接本地服务：${(error as Error).message}`);
  }
  let data: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const err = (data as { error?: { message?: string; hint?: string } } | null)?.error;
    throw new ApiError(err?.message ?? `请求失败（HTTP ${res.status}）`, err?.hint, res.status);
  }
  return data as T;
}

export const api = {
  overview: () => request<Overview>('/api/overview'),
  config: () => request<ConfigResponse>('/api/config'),
  saveConfig: (patch: Record<string, unknown>) =>
    request<{ ok: boolean; values: ConfigValues }>('/api/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  module: (moduleKey: string) =>
    request<ModuleItem>(`/api/module?module=${encodeURIComponent(moduleKey)}`),
  history: (name: string) =>
    request<{ snapshot: HistorySnapshot }>(`/api/history?name=${encodeURIComponent(name)}`),
  init: (payload: Record<string, unknown>) =>
    request<{ result: InitResult; summary: string }>('/api/init', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  syncPreview: (payload: { noLlm?: boolean }) =>
    request<SyncPreview>('/api/sync/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  sync: (payload: { noLlm?: boolean }) =>
    request<SyncResult>('/api/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  summarize: (payload: Record<string, unknown>) =>
    request<SummarizeResult>('/api/summarize', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  testLlm: () =>
    request<LlmTestResponse>('/api/llm/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};
