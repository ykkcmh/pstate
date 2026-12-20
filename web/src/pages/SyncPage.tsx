import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api';
import type { OverviewInitialized, SyncPreview, SyncResult } from '../types';
import { Badge, ErrorBanner, Icon, PageHeader, Terminal, formatCompactNumber } from '../components';
import type { TabId } from '../App';

const SYNC_STEPS = [
  '检测变化（Git diff / stat 对比，零 token）',
  '重新抽取骨架并计算双哈希',
  '免费信源收割，必要时批量调用 LLM',
  '校验符号并确定性拼装 PROJECT.md / STATE.md',
  '更新基线、manifest 与成本账单',
];

export default function SyncPage({
  overview,
  onDone,
  onNavigate,
  notify,
}: {
  overview: OverviewInitialized;
  onDone: () => Promise<void>;
  onNavigate: (tab: TabId) => void;
  notify: (message: string, tone?: 'success' | 'error') => void;
}) {
  const [noLlm, setNoLlm] = useState(false);
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [result, setResult] = useState<SyncResult | null>(null);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const [busy, setBusy] = useState<'preview' | 'sync' | null>(null);
  const [activeStep, setActiveStep] = useState(-1);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
    };
  }, []);

  const reportError = (err: unknown) => {
    if (err instanceof ApiError) setError({ message: err.message, hint: err.hint });
    else setError({ message: (err as Error).message });
  };

  const runPreview = async () => {
    setBusy('preview');
    setError(null);
    setResult(null);
    try {
      const res = await api.syncPreview({ noLlm });
      setPreview(res);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  };

  const runSync = async () => {
    setBusy('sync');
    setError(null);
    setPreview(null);
    setResult(null);
    setActiveStep(0);
    if (timerRef.current) window.clearInterval(timerRef.current);
    timerRef.current = window.setInterval(() => {
      setActiveStep((step) => (step < SYNC_STEPS.length - 1 ? step + 1 : step));
    }, 550);
    try {
      const res = await api.sync({ noLlm });
      setResult(res);
      if (timerRef.current) window.clearInterval(timerRef.current);
      setActiveStep(SYNC_STEPS.length);
      await onDone();
      notify(
        res.modulesUpdated > 0
          ? `同步完成：重建 ${res.modulesUpdated} 个模块，${res.llmCalls} 次 LLM 调用`
          : '同步完成：没有模块需要重建',
      );
    } catch (err) {
      if (timerRef.current) window.clearInterval(timerRef.current);
      setActiveStep(-1);
      reportError(err);
    } finally {
      setBusy(null);
    }
  };

  const running = busy === 'sync';

  return (
    <div className="page">
      <PageHeader
        title="同步变化"
        subtitle="只对发生语义变化（导出接口或新增文件）的模块重建摘要；无变化时 0 次 LLM 调用，除 manifest 时间戳外不重写文件。"
      />

      <div className="grid-main-side">
        <div className="stack">
          <section className="card card-pad">
            <div className="card-head">
              <div>
                <div className="card-title">执行同步</div>
                <div className="card-sub">建议先预览 dry-run：它会列出将重建的模块及原因，且不写任何文件</div>
              </div>
              <Badge variant={overview.llm.configured ? 'green' : 'amber'}>
                {overview.llm.configured ? `LLM: ${overview.llm.model}` : 'LLM 未配置'}
              </Badge>
            </div>

            {error ? (
              <div style={{ marginBottom: 14 }}>
                <ErrorBanner error={error} />
              </div>
            ) : null}

            <div className="stack">
              <label className="check-row">
                <input type="checkbox" checked={noLlm} onChange={(e) => setNoLlm(e.target.checked)} disabled={running} />
                本次不调用 LLM（--no-llm：仍然运行免费信源收割，其余用骨架占位）
              </label>

              <div className="row">
                <button type="button" className="btn btn-secondary" onClick={runPreview} disabled={busy !== null}>
                  <Icon name="eye" size={15} />
                  {busy === 'preview' ? '正在分析…' : '预览变化（dry-run）'}
                </button>
                <button type="button" className="btn btn-primary" onClick={runSync} disabled={busy !== null}>
                  <Icon name="play" size={15} />
                  {running ? '正在同步…' : '执行同步'}
                </button>
              </div>

              {running || (activeStep >= 0 && result) ? (
                <div className="steps">
                  {SYNC_STEPS.map((label, index) => {
                    const done = result ? true : index < activeStep;
                    const active = !result && index === activeStep;
                    return (
                      <div key={label} className={`step${done ? ' done' : ''}${active ? ' active' : ''}`}>
                        <span className="step-dot">{done ? '✓' : active ? '' : ''}</span>
                        <span>{label}</span>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </section>

          {preview ? (
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <div className="card-title">Dry-run 计划</div>
                  <div className="card-sub">
                    如果现在执行同步：{preview.filesChanged} 个文件变化，{preview.modulesUpdated} 个模块将被重建
                  </div>
                </div>
                <div className="chip-row">
                  <Badge variant={preview.modulesUpdated > 0 ? 'amber' : 'green'}>
                    {preview.modulesUpdated > 0 ? `${preview.modulesUpdated} 个模块` : '无需重建'}
                  </Badge>
                  {preview.nonsemantic.length ? <Badge variant="gray">{preview.nonsemantic.length} 个非语义变化</Badge> : null}
                </div>
              </div>
              <Terminal title="pstate sync --dry-run" text={preview.text} />
              {preview.modulesUpdated > 0 ? (
                <div className="row" style={{ marginTop: 14, justifyContent: 'flex-end' }}>
                  <button type="button" className="btn btn-primary" onClick={runSync} disabled={busy !== null}>
                    <Icon name="play" size={15} />
                    按此计划执行同步
                  </button>
                </div>
              ) : null}
            </section>
          ) : null}

          {result ? (
            <section className="card card-pad">
              <div className="card-head">
                <div>
                  <div className="card-title">同步结果</div>
                  <div className="card-sub">
                    本次处理 {result.filesChanged} 个变化文件，语义更新 {result.modulesUpdated} 个模块
                  </div>
                </div>
                <div className="chip-row">
                  <Badge variant="teal">{result.llmCalls} 次 LLM 调用</Badge>
                  <Badge variant="blue">~{formatCompactNumber(result.tokensUsed)} tokens</Badge>
                </div>
              </div>
              <Terminal title="pstate sync" text={result.billText} />
              {result.warnings.length ? (
                <div className="stack" style={{ marginTop: 12, gap: 8 }}>
                  {result.warnings.map((warning) => (
                    <div className="banner banner-warn" key={warning}>
                      <Icon name="warning" size={18} />
                      <div className="banner-text">{warning}</div>
                    </div>
                  ))}
                </div>
              ) : null}
              {result.dirtyModules.length ? (
                <div style={{ marginTop: 14 }}>
                  <div className="section-label">本次重建的模块</div>
                  <div className="tag-list">
                    {result.dirtyModules.map((m) => (
                      <code className="tag" key={m}>
                        {m}
                      </code>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="row" style={{ marginTop: 16 }}>
                <button type="button" className="btn btn-secondary" onClick={() => onNavigate('brief')}>
                  <Icon name="brief" size={15} />
                  查看接手简报
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => onNavigate('modules')}>
                  <Icon name="modules" size={15} />
                  浏览模块摘要
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => onNavigate('dashboard')}>
                  <Icon name="dashboard" size={15} />
                  返回概览
                </button>
              </div>
            </section>
          ) : null}
        </div>

        <aside className="stack">
          <section className="card card-pad">
            <div className="card-title" style={{ marginBottom: 10 }}>
              当前状态
            </div>
            <div className="task-list">
              <div className="task-row">
                <div className="task-key">新鲜度</div>
                <div className="task-val">{overview.freshness.level}</div>
              </div>
              <div className="task-row">
                <div className="task-key">变化文件</div>
                <div className="task-val">{overview.freshness.changedCount}</div>
              </div>
              <div className="task-row">
                <div className="task-key">stale 模块</div>
                <div className="task-val">{overview.staleCount}</div>
              </div>
              <div className="task-row">
                <div className="task-key">基线</div>
                <div className="task-val">
                  {overview.baseline.commit ? `commit ${overview.baseline.commit.slice(0, 7)}` : '工作区快照'}
                </div>
              </div>
            </div>
          </section>
          <section className="card card-pad">
            <div className="card-title" style={{ marginBottom: 10 }}>
              这一步会发生什么
            </div>
            <div className="stack small muted" style={{ gap: 8 }}>
              <div>1. 对比基线，计算内容哈希与接口哈希；注释或函数体改动不会重建模块。</div>
              <div>2. 有足够 README/注释的模块直接生成 harvest 摘要，不花 token。</div>
              <div>3. 其余脏模块装箱后调用 LLM；失败或未配置时降级为骨架占位。</div>
              <div>4. 校验摘要声称的符号是否仍存在于当前骨架，不存在则标 stale。</div>
              <div>5. 确定性拼装文档并更新基线，输出成本账单。</div>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
