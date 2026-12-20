import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api';
import type { ConfigResponse, ConfigValues, LlmTestResponse, OverviewInitialized } from '../types';
import { Badge, ErrorBanner, Icon, PageHeader } from '../components';

interface FormState {
  dir: string;
  moduleDepth: string;
  ignore: string;
  baseUrl: string;
  model: string;
  maxInputTokens: string;
  includeHarvest: boolean;
  budget: string;
  hotModules: string;
  briefMaxLines: string;
}

function formFromValues(values: ConfigValues): FormState {
  return {
    dir: values.dir,
    moduleDepth: String(values.moduleDepth),
    ignore: values.ignore.join('\n'),
    baseUrl: values.llm.baseUrl,
    model: values.llm.model,
    maxInputTokens: String(values.llm.maxInputTokens),
    includeHarvest: values.llm.includeHarvest,
    budget: String(values.init.budget),
    hotModules: String(values.init.hotModules),
    briefMaxLines: String(values.resume.briefMaxLines),
  };
}

export default function SettingsPage({
  overview,
  onDone,
  notify,
}: {
  overview: OverviewInitialized;
  onDone: () => Promise<void>;
  notify: (message: string, tone?: 'success' | 'error') => void;
}) {
  const [config, setConfig] = useState<ConfigResponse | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [initial, setInitial] = useState<FormState | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<LlmTestResponse | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.config();
      const nextForm = formFromValues(res.values);
      setConfig(res);
      setForm(nextForm);
      setInitial(nextForm);
    } catch (err) {
      if (err instanceof ApiError) setError({ message: err.message, hint: err.hint });
      else setError({ message: (err as Error).message });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = useMemo(() => {
    if (!form || !initial) return {};
    const result: Record<string, unknown> = {};
    if (form.dir !== initial.dir) result.dir = form.dir.trim() || null;
    if (form.moduleDepth !== initial.moduleDepth) result.moduleDepth = form.moduleDepth.trim() === '' ? null : Number(form.moduleDepth);
    if (form.ignore !== initial.ignore) {
      result.ignore = form.ignore
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    }
    const llmPatch: Record<string, unknown> = {};
    if (form.baseUrl !== initial.baseUrl) llmPatch.baseUrl = form.baseUrl.trim() || null;
    if (form.model !== initial.model) llmPatch.model = form.model.trim() || null;
    if (form.maxInputTokens !== initial.maxInputTokens) {
      llmPatch.maxInputTokens = form.maxInputTokens.trim() === '' ? null : Number(form.maxInputTokens);
    }
    if (form.includeHarvest !== initial.includeHarvest) llmPatch.includeHarvest = form.includeHarvest;
    if (Object.keys(llmPatch).length) result.llm = llmPatch;

    const initPatch: Record<string, unknown> = {};
    if (form.budget !== initial.budget) initPatch.budget = form.budget.trim() === '' ? null : Number(form.budget);
    if (form.hotModules !== initial.hotModules) initPatch.hotModules = form.hotModules.trim() === '' ? null : Number(form.hotModules);
    if (Object.keys(initPatch).length) result.init = initPatch;

    const resumePatch: Record<string, unknown> = {};
    if (form.briefMaxLines !== initial.briefMaxLines) {
      resumePatch.briefMaxLines = form.briefMaxLines.trim() === '' ? null : Number(form.briefMaxLines);
    }
    if (Object.keys(resumePatch).length) result.resume = resumePatch;
    return result;
  }, [form, initial]);

  const dirty = Object.keys(patch).length > 0;

  const update = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const save = async () => {
    if (!dirty) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveConfig(patch);
      const nextForm = formFromValues(res.values);
      setForm(nextForm);
      setInitial(nextForm);
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              exists: true,
              values: res.values,
              llm: {
                configured: res.values.llm.baseUrl !== '' && res.values.llm.apiKeyConfigured && res.values.llm.model !== '',
                missingReason: '',
              },
            }
          : prev,
      );
      await onDone();
      await load();
      notify('配置已保存到 .pstaterc.json');
    } catch (err) {
      if (err instanceof ApiError) setError({ message: err.message, hint: err.hint });
      else setError({ message: (err as Error).message });
      notify('保存配置失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  const testLlm = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testLlm();
      setTestResult(res);
    } catch (err) {
      const hint = err instanceof ApiError ? err.hint : undefined;
      setTestResult({ ok: false, error: `${(err as Error).message}${hint ? `（${hint}）` : ''}` });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="设置"
        subtitle="编辑项目根目录的 .pstaterc.json。API Key 不会写入这里，也不会显示；它始终来自环境变量 PSTATE_API_KEY。"
        actions={
          <button type="button" className="btn btn-secondary" onClick={load} disabled={loading || saving}>
            <Icon name="refresh" size={15} />
            重新读取
          </button>
        }
      />

      {error ? <ErrorBanner error={error} /> : null}

      <div className="grid-main-side">
        <div className="stack">
          {loading || !form || !config ? (
            <section className="card card-pad">
              <div className="loading-screen" style={{ minHeight: 180 }}>
                <span className="spinner" />
                正在读取配置…
              </div>
            </section>
          ) : (
            <>
              <section className="card card-pad">
                <div className="settings-section-title">项目与状态目录</div>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="set-dir">状态目录（dir）</label>
                    <input id="set-dir" className="input mono" value={form.dir} onChange={(e) => update('dir', e.target.value)} placeholder=".project-state" />
                    <div className="field-hint">相对项目根目录；修改后会切换到该目录下的状态文件，需重新 init 或已有状态。</div>
                  </div>
                  <div className="field">
                    <label htmlFor="set-depth">模块深度（moduleDepth）</label>
                    <input id="set-depth" className="input" type="number" min={1} value={form.moduleDepth} onChange={(e) => update('moduleDepth', e.target.value)} />
                    <div className="field-hint">按目录前 N 层划分模块，默认 2。</div>
                  </div>
                  <div className="field span-2">
                    <label htmlFor="set-ignore">额外忽略规则（ignore，每行一个 glob）</label>
                    <textarea id="set-ignore" className="textarea code" value={form.ignore} onChange={(e) => update('ignore', e.target.value)} rows={4} />
                    <div className="field-hint">与 .gitignore 和内置忽略表叠加。内置已忽略 node_modules、dist、锁文件、二进制、大于 1MB 与 minified 文件。</div>
                  </div>
                </div>
              </section>

              <section className="card card-pad">
                <div className="settings-section-title">LLM（OpenAI 兼容接口）</div>
                <div className="form-grid">
                  <div className="field span-2">
                    <label htmlFor="set-baseurl">Base URL（llm.baseUrl）</label>
                    <input id="set-baseurl" className="input mono" value={form.baseUrl} onChange={(e) => update('baseUrl', e.target.value)} placeholder="https://api.example.com/v1 或留空使用 PSTATE_BASE_URL" />
                    <div className="field-hint">请求会发到 &lt;baseUrl&gt;/chat/completions。留空表示使用默认环境变量引用。</div>
                  </div>
                  <div className="field">
                    <label htmlFor="set-model">模型（llm.model）</label>
                    <input id="set-model" className="input mono" value={form.model} onChange={(e) => update('model', e.target.value)} placeholder="模型名 或留空使用 PSTATE_MODEL" />
                  </div>
                  <div className="field">
                    <label htmlFor="set-maxinput">单请求输入上限（llm.maxInputTokens）</label>
                    <input id="set-maxinput" className="input" type="number" min={1} value={form.maxInputTokens} onChange={(e) => update('maxInputTokens', e.target.value)} />
                  </div>
                  <label className="check-row span-2">
                    <input type="checkbox" checked={form.includeHarvest} onChange={(e) => update('includeHarvest', e.target.checked)} />
                    将免费收割文本随骨架一起发送给 LLM（llm.includeHarvest）
                  </label>
                </div>
                <div className="divider" />
                <div className="row-between">
                  <div className="llm-status">
                    <span className="muted small">API Key（环境变量 PSTATE_API_KEY）</span>
                    {config.values.llm.apiKeyConfigured ? <Badge variant="green">已配置</Badge> : <Badge variant="amber">未配置</Badge>}
                  </div>
                  <button type="button" className="btn btn-secondary" onClick={testLlm} disabled={testing || !config.llm.configured}>
                    <Icon name="bolt" size={15} />
                    {testing ? '测试中…' : '测试 LLM 连接'}
                  </button>
                </div>
                {!config.llm.configured ? (
                  <div className="field-hint" style={{ marginTop: 8 }}>
                    尚未配置完整：{config.llm.missingReason || '缺少 baseUrl / apiKey / model'}。请设置环境变量后重启本地服务。
                  </div>
                ) : (
                  <div className="field-hint" style={{ marginTop: 8 }}>
                    测试会发送 1 次最小请求（空模块列表），可能产生少量 token 费用。模型：{config.values.llm.model}。
                  </div>
                )}
                {testResult ? (
                  <div className={`test-result ${testResult.ok ? 'ok' : 'fail'}`}>
                    {testResult.ok
                      ? `连接成功 · 模型 ${testResult.model ?? '未知'} · 延迟 ${testResult.latencyMs ?? '—'} ms${testResult.tokens != null ? ` · ${testResult.tokens} tokens` : ''}`
                      : `连接失败：${testResult.error ?? '未知错误'}`}
                  </div>
                ) : null}
              </section>

              <section className="card card-pad">
                <div className="settings-section-title">init 与 resume</div>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="set-budget">init 预算（init.budget，tokens）</label>
                    <input id="set-budget" className="input" type="number" min={1} value={form.budget} onChange={(e) => update('budget', e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="set-hot">最多采样模块（init.hotModules）</label>
                    <input id="set-hot" className="input" type="number" min={1} value={form.hotModules} onChange={(e) => update('hotModules', e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="set-brief">简报最大行数（resume.briefMaxLines）</label>
                    <input id="set-brief" className="input" type="number" min={1} value={form.briefMaxLines} onChange={(e) => update('briefMaxLines', e.target.value)} />
                  </div>
                </div>
                <div className="settings-save-bar">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => initial && setForm(initial)}
                    disabled={!dirty || saving}
                  >
                    放弃修改
                  </button>
                  <button type="button" className="btn btn-primary" onClick={save} disabled={!dirty || saving}>
                    <Icon name="check" size={15} />
                    {saving ? '正在保存…' : '保存配置'}
                  </button>
                </div>
              </section>
            </>
          )}
        </div>

        <aside className="stack">
          <section className="card card-pad">
            <div className="card-title" style={{ marginBottom: 10 }}>
              配置文件
            </div>
            <div className="stack small" style={{ gap: 10 }}>
              <div>
                <div className="mini-label">项目根目录</div>
                <div className="mini-value file-name">{overview.root}</div>
              </div>
              <div>
                <div className="mini-label">配置文件路径</div>
                <div className="mini-value file-name">{config?.filePath ?? `${overview.root}/.pstaterc.json`}</div>
              </div>
              <div className="row">
                <span className="muted">文件状态</span>
                {config?.exists ? <Badge variant="green">已存在</Badge> : <Badge variant="gray">使用默认值</Badge>}
              </div>
            </div>
            <div className="divider" />
            <div className="row small">
              <span className="muted">LLM</span>
              {overview.llm.configured ? <Badge variant="green">已配置</Badge> : <Badge variant="amber">未配置</Badge>}
            </div>
            <div className="field-hint" style={{ marginTop: 8 }}>
              环境变量 PSTATE_BASE_URL / PSTATE_API_KEY / PSTATE_MODEL 的优先级体现在默认 env: 引用上；页面不会读取或显示 Key 明文。
            </div>
          </section>
          <section className="card card-pad">
            <div className="card-title" style={{ marginBottom: 10 }}>
              安全说明
            </div>
            <div className="stack small muted" style={{ gap: 8 }}>
              <div>服务只监听 127.0.0.1，仅本机可访问。</div>
              <div>更改配置会写入项目根目录 .pstaterc.json；不会保存 API Key。</div>
              <div>修改 dir 或 moduleDepth 会影响后续 sync/resume 使用的模块划分，请谨慎调整。</div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
