import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import type { OverviewUninitialized } from '../types';
import { ErrorBanner, Icon, Terminal } from '../components';

export default function Onboarding({
  overview,
  onDone,
}: {
  overview: OverviewUninitialized;
  onDone: (summary: string) => void;
}) {
  const [goal, setGoal] = useState('');
  const [current, setCurrent] = useState('');
  const [done, setDone] = useState('');
  const [budget, setBudget] = useState('60000');
  const [maxModules, setMaxModules] = useState('10');
  const [noLlm, setNoLlm] = useState(!overview.llm.configured);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const [summary, setSummary] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setSummary(null);
    try {
      const payload: Record<string, unknown> = {
        goal: goal.trim(),
        current: current.trim(),
        done: done.trim(),
        noLlm,
      };
      if (budget.trim()) payload.budget = Number(budget);
      if (maxModules.trim()) payload.maxModules = Number(maxModules);
      const res = await api.init(payload);
      setSummary(res.summary);
      onDone(res.summary);
    } catch (err) {
      if (err instanceof ApiError) setError({ message: err.message, hint: err.hint });
      else setError({ message: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="onboarding">
      <div className="onboarding-inner">
        <section>
          <div className="onboarding-brand">
            <span className="brand-mark">p</span>
            <span className="onboarding-brand-name">pstate</span>
          </div>
          <h1>让下一个 Agent 读一份短的接手简报，而不是重新通读整个项目。</h1>
          <p className="onboarding-lead">
            为项目维护一份随开发自动更新的状态文档。同步的成本只和这次有什么新东西值得知道有关，而不是仓库有多大。
          </p>
          <ul className="feature-list">
            <li>
              <span className="feature-check">
                <Icon name="check" size={12} />
              </span>
              <span>扫描入口点与 churn 热点模块，自动写入 PROJECT.md、STATE.md 与 manifest.json</span>
            </li>
            <li>
              <span className="feature-check">
                <Icon name="check" size={12} />
              </span>
              <span>只重建发生语义变化的模块；无变化时 0 次 LLM 调用、不重写文件</span>
            </li>
            <li>
              <span className="feature-check">
                <Icon name="check" size={12} />
              </span>
              <span>resume 接手简报包含新鲜度、当前任务、未提交改动、失败测试线索与模块摘要</span>
            </li>
            <li>
              <span className="feature-check">
                <Icon name="check" size={12} />
              </span>
              <span>纯本地运行：不执行项目命令、只读 Git、敏感文件不进 LLM</span>
            </li>
          </ul>
          <div className="banner banner-info" style={{ marginTop: 24 }}>
            <Icon name="folder" size={18} />
            <div>
              <div className="banner-title">当前项目</div>
              <div className="banner-text">
                {overview.projectName} · <code>{overview.root}</code>
              </div>
            </div>
          </div>
        </section>

        <section className="card onboarding-card">
          <h2>初始化项目状态</h2>
          <p className="card-sub">
            只需要三个答案。初始化会扫描项目并采样入口点与热点模块，其余模块登记为一行占位。
          </p>
          {error ? <ErrorBanner error={error} /> : null}
          {summary ? (
            <div className="stack" style={{ marginBottom: 16 }}>
              <Terminal title="pstate init" text={summary} />
            </div>
          ) : null}
          <form onSubmit={submit} className="stack">
            <div className="field">
              <label htmlFor="ob-goal">1. 项目目标（一句话）</label>
              <input
                id="ob-goal"
                className="input"
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                placeholder="例如：Ship a notes app with login and billing"
              />
            </div>
            <div className="field">
              <label htmlFor="ob-current">2. 当前在做什么</label>
              <input
                id="ob-current"
                className="input"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                placeholder="例如：完成登录功能，空密码仍会被视为成功"
              />
            </div>
            <div className="field">
              <label htmlFor="ob-done">3. 怎么算完成（验证命令）</label>
              <input
                id="ob-done"
                className="input"
                value={done}
                onChange={(e) => setDone(e.target.value)}
                placeholder="例如：npm test"
              />
            </div>

            <details className="advanced">
              <summary>高级选项（预算 / 采样模块数 / LLM）</summary>
              <div className="advanced-body">
                <div className="field">
                  <label htmlFor="ob-budget">init 预算（tokens）</label>
                  <input
                    id="ob-budget"
                    className="input"
                    type="number"
                    min={1}
                    value={budget}
                    onChange={(e) => setBudget(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="ob-max">最多采样模块数</label>
                  <input
                    id="ob-max"
                    className="input"
                    type="number"
                    min={1}
                    value={maxModules}
                    onChange={(e) => setMaxModules(e.target.value)}
                  />
                </div>
                <label className="check-row span-2">
                  <input type="checkbox" checked={noLlm} onChange={(e) => setNoLlm(e.target.checked)} />
                  本次不调用 LLM（--no-llm；免费信源收割和骨架占位仍然工作）
                </label>
              </div>
            </details>

            <div className="banner banner-info">
              <Icon name="info" size={18} />
              <div className="banner-text">
                {overview.llm.configured ? (
                  <>检测到 LLM 已配置（模型：{overview.llm.model ?? '未知'}）。</>
                ) : (
                  <>未检测到 LLM 配置（{overview.llm.missingReason || '缺少环境变量'}）。可以先用 --no-llm 离线初始化，之后再配置。</>
                )}
              </div>
            </div>

            <button type="submit" className="btn btn-primary btn-lg" disabled={busy}>
              {busy ? (
                <>
                  <span className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} />
                  正在扫描并初始化…
                </>
              ) : (
                <>
                  <Icon name="bolt" size={17} />
                  初始化项目状态
                </>
              )}
            </button>
            <div className="field-hint">
              会写入 <code>{overview.dir}/</code> 并幂等追加 <code>.gitignore</code> 的 modules/ 与 history/ 条目。
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
