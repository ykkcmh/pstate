import { useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import type { HistoryEntry, HistorySnapshot, OverviewInitialized, SummarizeResult } from '../types';
import {
  Badge,
  ErrorBanner,
  HistoryList,
  Icon,
  Modal,
  PageHeader,
  Terminal,
  formatDateTime,
  shortHash,
} from '../components';
import type { TabId } from '../App';

export default function SummarizePage({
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
  const [current, setCurrent] = useState(overview.task.current ?? '');
  const [next, setNext] = useState(overview.task.next ?? '');
  const [clearCurrent, setClearCurrent] = useState(false);
  const [clearNext, setClearNext] = useState(false);
  const [noAi, setNoAi] = useState(!overview.llm.configured);
  const [busy, setBusy] = useState<'form' | 'only' | null>(null);
  const [error, setError] = useState<{ message: string; hint?: string } | null>(null);
  const [result, setResult] = useState<SummarizeResult | null>(null);
  const [snapshot, setSnapshot] = useState<HistorySnapshot | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  useEffect(() => {
    setCurrent(overview.task.current ?? '');
    setNext(overview.task.next ?? '');
  }, [overview.task.current, overview.task.next]);

  const reportError = (err: unknown) => {
    if (err instanceof ApiError) setError({ message: err.message, hint: err.hint });
    else setError({ message: (err as Error).message });
  };

  const openSnapshot = async (entry: HistoryEntry) => {
    setHistoryError(null);
    try {
      const res = await api.history(entry.name);
      setSnapshot(res.snapshot);
    } catch (err) {
      setHistoryError((err as Error).message);
    }
  };

  const run = async (mode: 'form' | 'only') => {
    setBusy(mode);
    setError(null);
    setResult(null);
    try {
      const payload: Record<string, unknown> = { noAi };
      if (mode === 'form') {
        if (clearCurrent) payload.clearCurrent = true;
        else if (current !== (overview.task.current ?? '')) payload.newCurrent = current;
        if (clearNext) payload.clearNext = true;
        else if (next !== (overview.task.next ?? '')) payload.newNext = next;
      }
      const res = await api.summarize(payload);
      setResult(res);
      setClearCurrent(false);
      setClearNext(false);
      await onDone();
      notify(`检查点已归档：${res.checkpoint}`);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(null);
    }
  };

  const changedCurrent = !clearCurrent && current !== (overview.task.current ?? '');
  const changedNext = !clearNext && next !== (overview.task.next ?? '');
  const hasTaskEdits = clearCurrent || clearNext || changedCurrent || changedNext;

  return (
    <div className="page">
      <PageHeader
        title="归档与历史"
        subtitle="把当前 PROJECT.md / STATE.md / manifest.json 归档到 history/，更新任务状态，并将基线重置到当前工作区。历史快照永远不会被删除。"
      />

      {error ? <ErrorBanner error={error} /> : null}

      <div className="grid-main-side">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <div className="card-title">更新任务并归档检查点</div>
              <div className="card-sub">确认已完成的事项可以在这里清除，或改写下一步后归档</div>
            </div>
          </div>

          <div className="stack">
            <label className="check-row">
              <input type="checkbox" checked={noAi} onChange={(e) => setNoAi(e.target.checked)} disabled={busy !== null} />
              纯机械归档（--no-ai）：不调用 LLM；旧摘要保留，受影响模块标记 stale
            </label>
            {!overview.llm.configured ? (
              <div className="banner banner-info">
                <Icon name="info" size={18} />
                <div className="banner-text">当前未配置 LLM。即使不勾选 --no-ai，也会使用免费收割/骨架占位，不会产生模型调用。</div>
              </div>
            ) : null}

            <div className="field">
              <div className="row-between">
                <label htmlFor="sum-current">当前任务</label>
                <label className="check-row small">
                  <input
                    type="checkbox"
                    checked={clearCurrent}
                    onChange={(e) => setClearCurrent(e.target.checked)}
                    disabled={!overview.task.current || busy !== null}
                  />
                  已完成，归档后清除
                </label>
              </div>
              <textarea
                id="sum-current"
                className="textarea"
                value={clearCurrent ? '' : current}
                onChange={(e) => setCurrent(e.target.value)}
                placeholder="当前正在做什么；留空表示清除当前任务"
                disabled={clearCurrent || busy !== null}
              />
            </div>

            <div className="field">
              <div className="row-between">
                <label htmlFor="sum-next">下一步</label>
                <label className="check-row small">
                  <input
                    type="checkbox"
                    checked={clearNext}
                    onChange={(e) => setClearNext(e.target.checked)}
                    disabled={!overview.task.next || busy !== null}
                  />
                  已完成，归档后清除
                </label>
              </div>
              <textarea
                id="sum-next"
                className="textarea"
                value={clearNext ? '' : next}
                onChange={(e) => setNext(e.target.value)}
                placeholder="下一步做什么；留空表示清除下一步"
                disabled={clearNext || busy !== null}
              />
            </div>

            <div className="row">
              <button type="button" className="btn btn-primary" onClick={() => run('form')} disabled={busy !== null}>
                <Icon name="archive" size={15} />
                {busy === 'form' ? '正在归档…' : hasTaskEdits ? '保存任务并归档检查点' : '归档检查点'}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => run('only')} disabled={busy !== null}>
                <Icon name="clock" size={15} />
                {busy === 'only' ? '正在归档…' : '仅归档，不改任务'}
              </button>
            </div>
            <div className="field-hint">
              {noAi
                ? '机械归档会保留旧摘要文本并重置基线；受影响的模块会标记 stale，等待之后 sync 重新生成。'
                : overview.llm.configured
                  ? '归档前会先执行一次增量更新（含 LLM 摘要），再重置基线。'
                  : '归档前会先执行一次增量更新，再重置基线。'}
            </div>
          </div>

          {result ? (
            <div className="stack" style={{ marginTop: 18 }}>
              <div className="divider" />
              <div className="banner banner-success">
                <Icon name="check" size={18} />
                <div className="banner-text">
                  已归档检查点 <code>{result.checkpoint}</code>，基线重置到{' '}
                  {result.baselineCommit ? `commit ${shortHash(result.baselineCommit)}` : '当前工作区快照'}。
                </div>
              </div>
              <div className="list-grid">
                <div className="mini-card">
                  <span className="mini-label">归档路径</span>
                  <span className="mini-value file-name">{result.historyRelPath}</span>
                </div>
                <div className="mini-card">
                  <span className="mini-label">LLM 调用 / tokens</span>
                  <span className="mini-value">
                    {result.llmCalls} calls · ~{result.tokensUsed} tokens
                  </span>
                </div>
                <div className="mini-card">
                  <span className="mini-label">清除项</span>
                  <span className="mini-value">{result.cleared.length ? result.cleared.join(', ') : '无'}</span>
                </div>
                <div className="mini-card">
                  <span className="mini-label">stale 模块</span>
                  <span className="mini-value">{result.staleModules.length ? result.staleModules.join(', ') : '无'}</span>
                </div>
              </div>
              {result.warnings.length ? (
                <div className="stack" style={{ gap: 8 }}>
                  {result.warnings.map((w) => (
                    <div className="banner banner-warn" key={w}>
                      <Icon name="warning" size={18} />
                      <div className="banner-text">{w}</div>
                    </div>
                  ))}
                </div>
              ) : null}
              <div className="row">
                <button type="button" className="btn btn-secondary" onClick={() => onNavigate('brief')}>
                  <Icon name="brief" size={15} />
                  查看接手简报
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => onNavigate('dashboard')}>
                  <Icon name="dashboard" size={15} />
                  返回概览
                </button>
              </div>
            </div>
          ) : null}
        </section>

        <aside className="stack">
          <section className="card card-pad">
            <div className="card-title" style={{ marginBottom: 10 }}>
              当前基线
            </div>
            <div className="task-list">
              <div className="task-row">
                <div className="task-key">Commit</div>
                <div className="task-val">{overview.baseline.commit ? shortHash(overview.baseline.commit) : '工作区快照'}</div>
              </div>
              <div className="task-row">
                <div className="task-key">归档时间</div>
                <div className="task-val">{formatDateTime(overview.baseline.capturedAt)}</div>
              </div>
              <div className="task-row">
                <div className="task-key">检查点数</div>
                <div className="task-val">{overview.history.length}</div>
              </div>
            </div>
          </section>
          <section className="card card-pad">
            <div className="card-title" style={{ marginBottom: 10 }}>
              提示
            </div>
            <div className="stack small muted" style={{ gap: 8 }}>
              <div>归档的是执行前的 PROJECT.md / STATE.md / manifest.json 快照。</div>
              <div>检查点目录名包含时间戳与短 commit，同名冲突时自动追加 -2、-3。</div>
              <div>历史目录在 .gitignore 中，不会随 Git 提交，但也不会被工具删除。</div>
            </div>
          </section>
        </aside>
      </div>

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <div className="card-title">历史检查点（{overview.history.length}）</div>
            <div className="card-sub">点击任意检查点可查看当时归档的 PROJECT.md、STATE.md 与元数据</div>
          </div>
        </div>
        {historyError ? <ErrorBanner error={historyError} /> : null}
        <HistoryList entries={overview.history} onOpen={openSnapshot} />
      </section>

      {snapshot ? (
        <Modal
          title={snapshot.name}
          subtitle="归档快照（只读）"
          onClose={() => setSnapshot(null)}
          wide
        >
          <div className="stack">
            <div className="row">
              <Badge variant="blue">PROJECT.md</Badge>
              <Badge variant="blue">STATE.md</Badge>
              <Badge variant="gray">meta.json</Badge>
            </div>
            <div>
              <div className="section-label">PROJECT.md</div>
              <Terminal title="PROJECT.md" text={snapshot.project ?? '（缺失）'} maxHeight={260} />
            </div>
            <div>
              <div className="section-label">STATE.md</div>
              <Terminal title="STATE.md" text={snapshot.state ?? '（缺失）'} maxHeight={260} />
            </div>
            <div>
              <div className="section-label">meta.json</div>
              <pre className="code-block">{snapshot.meta ? JSON.stringify(snapshot.meta, null, 2) : '（缺失）'}</pre>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
