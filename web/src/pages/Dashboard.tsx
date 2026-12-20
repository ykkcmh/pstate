import type { OverviewInitialized, ModuleItem } from '../types';
import {
  Badge,
  Icon,
  PageHeader,
  formatCompactNumber,
  formatDateTime,
  freshnessLabel,
  freshnessVariant,
  shortHash,
  sourceBadgeVariant,
} from '../components';
import type { TabId } from '../App';

export default function Dashboard({
  overview,
  onNavigate,
  onOpenModule,
  onRefresh,
  refreshing,
}: {
  overview: OverviewInitialized;
  onNavigate: (tab: TabId) => void;
  onOpenModule: (item: ModuleItem) => void;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  const { freshness, stats, task, baseline, goal, done, modules } = overview;
  const levelClass = freshness.level === 'fresh' ? 'hero-fresh' : freshness.level === 'facts-behind' ? 'hero-behind' : 'hero-stale';
  const heroTitle =
    freshness.level === 'fresh'
      ? '状态与工作区一致，可以直接开始或交接'
      : freshness.level === 'facts-behind'
        ? '检测到非当前任务模块的改动，不阻断当前任务'
        : '当前任务相关模块有改动，建议先同步';

  return (
    <div className="page">
      <PageHeader
        title="概览"
        subtitle="项目状态、当前任务与新鲜度一览。所有数据来自本地 manifest 与当前工作区对比，不自动修改任何文件。"
        actions={
          <>
            <span className="muted small">基线：{baseline.commit ? `commit ${shortHash(baseline.commit)}` : '工作区快照'} · {formatDateTime(baseline.capturedAt)}</span>
            <button type="button" className="btn btn-secondary" onClick={onRefresh} disabled={refreshing}>
              <Icon name="refresh" size={15} />
              {refreshing ? '刷新中…' : '刷新'}
            </button>
          </>
        }
      />

      <section className={`card hero ${levelClass}`}>
        <div>
          <div className="hero-kicker">
            <Badge variant={freshnessVariant(freshness.level)}>{freshnessLabel(freshness.level)}</Badge>
            {freshness.level === 'stale' ? <span className="muted small">先运行 sync 再交接</span> : null}
          </div>
          <h2 className="hero-title">{heroTitle}</h2>
          <div className="hero-line">{freshness.line}</div>
          {freshness.level === 'stale' ? (
            <div className="banner banner-warn" style={{ marginTop: 14 }}>
              <Icon name="warning" size={18} />
              <div className="banner-text">
                变化涉及当前任务模块：请先运行 <code>pstate sync</code>（或在本控制台「同步」页执行），再查看接手简报。本工具不会自动同步。
              </div>
            </div>
          ) : null}
          {freshness.level === 'facts-behind' ? (
            <div className="banner banner-info" style={{ marginTop: 14 }}>
              <Icon name="info" size={18} />
              <div className="banner-text">
                有非当前任务模块的改动。可以继续当前任务，也可以稍后同步刷新总述。
              </div>
            </div>
          ) : null}
          <div className="hero-metrics">
            <div className="metric">
              <div className="metric-value">{freshness.changedCount}</div>
              <div className="metric-label">变化文件</div>
            </div>
            <div className="metric">
              <div className="metric-value">{freshness.taskRelatedCount}</div>
              <div className="metric-label">涉及当前任务</div>
            </div>
            <div className="metric">
              <div className="metric-value">{overview.moduleCount}</div>
              <div className="metric-label">模块</div>
            </div>
            <div className="metric">
              <div className="metric-value">{overview.staleCount}</div>
              <div className="metric-label">stale 模块</div>
            </div>
            <div className="metric">
              <div className="metric-value">{freshness.briefLines}</div>
              <div className="metric-label">简报行数</div>
            </div>
          </div>
        </div>
        <div className="hero-actions">
          <button type="button" className="btn btn-primary" onClick={() => onNavigate('sync')}>
            <Icon name="sync" size={15} />
            同步变化
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => onNavigate('brief')}>
            <Icon name="brief" size={15} />
            查看接手简报
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => onNavigate('summarize')}>
            <Icon name="archive" size={15} />
            归档检查点
          </button>
        </div>
      </section>

      <div className="grid-main-side">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <div className="card-title">项目目标与当前任务</div>
              <div className="card-sub">新人或新 Agent 接手时最先要知道的三件事</div>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate('summarize')}>
              更新任务
              <Icon name="arrowRight" size={14} />
            </button>
          </div>
          <div className="goal-text">{goal}</div>
          <div className="divider" />
          <div className="task-list">
            <div className="task-row">
              <div className="task-key">当前任务</div>
              <div className="task-val">{task.current ?? <span className="muted">（未指定）</span>}</div>
            </div>
            <div className="task-row">
              <div className="task-key">下一步</div>
              <div className="task-val">{task.next ?? <span className="muted">（无）</span>}</div>
            </div>
            <div className="task-row">
              <div className="task-key">怎么算完成</div>
              <div className="task-val">
                <code>{done}</code>
              </div>
            </div>
          </div>
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <div className="card-title">累计统计</div>
              <div className="card-sub">只在需要时支付理解成本</div>
            </div>
          </div>
          <div className="stat-grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
            <div className="stat-card">
              <div className="stat-label">
                <Icon name="sync" size={13} />
                同步次数
              </div>
              <div className="stat-value">{stats.syncs}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">
                <Icon name="bolt" size={13} />
                LLM 调用
              </div>
              <div className="stat-value">{stats.llmCalls}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">
                <Icon name="layers" size={13} />
                已用 tokens
              </div>
              <div className="stat-value">{formatCompactNumber(stats.tokensUsed)}</div>
              <div className="stat-hint">{stats.tokensUsed.toLocaleString()} tokens</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">
                <Icon name="check" size={13} />
                估算节省
              </div>
              <div className="stat-value">{formatCompactNumber(stats.tokensSavedEstimate)}</div>
              <div className="stat-hint">相比全量重读估算</div>
            </div>
          </div>
          <div className="divider" />
          <div className="row-between small">
            <span className="muted">LLM 状态</span>
            {overview.llm.configured ? <Badge variant="green">已配置 · {overview.llm.model}</Badge> : <Badge variant="amber">未配置</Badge>}
          </div>
        </section>
      </div>

      <div className="grid-main-side">
        <section className="card card-pad">
          <div className="card-head">
            <div>
              <div className="card-title">变化与接手线索</div>
              <div className="card-sub">基于当前工作区与基线比较；resume 只做静态检测，不执行测试</div>
            </div>
          </div>
          {freshness.changedPaths.length || freshness.uncommittedFiles.length || freshness.testClues.length ? (
            <div className="stack">
              {freshness.changedPaths.length ? (
                <div>
                  <div className="section-label">自基线以来发生变化的文件（{freshness.changedPaths.length}）</div>
                  <div className="tag-list">
                    {freshness.changedPaths.slice(0, 24).map((p) => (
                      <code className="tag" key={p}>
                        {p}
                      </code>
                    ))}
                    {freshness.changedPaths.length > 24 ? <span className="muted small">等 {freshness.changedPaths.length} 个</span> : null}
                  </div>
                </div>
              ) : null}
              {freshness.uncommittedFiles.length ? (
                <div>
                  <div className="section-label">未提交改动（{freshness.uncommittedFiles.length}）</div>
                  <div className="tag-list">
                    {freshness.uncommittedFiles.slice(0, 16).map((p) => (
                      <code className="tag" key={p}>
                        {p}
                      </code>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="muted small">未提交改动：无（Git 工作区干净或非 Git 项目）</div>
              )}
              {freshness.testClues.length ? (
                <div>
                  <div className="section-label">失败测试线索（静态标记，未运行测试）</div>
                  <div className="stack" style={{ gap: 7 }}>
                    {freshness.testClues.map((clue) => (
                      <div className="mini-card" key={clue.relPath}>
                        <span className="file-name">{clue.relPath}</span>
                        <div className="row" style={{ gap: 6 }}>
                          {clue.uncommitted ? <Badge variant="amber">未提交</Badge> : null}
                          {clue.changedSinceBaseline ? <Badge variant="blue">自上次同步有变化</Badge> : null}
                          {clue.markers.length ? <Badge variant="red">{clue.markers.join('、')}</Badge> : <Badge variant="gray">测试文件</Badge>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="empty-state">工作区与基线一致，没有待处理的改动。</div>
          )}
        </section>

        <section className="card card-pad">
          <div className="card-head">
            <div>
              <div className="card-title">常用操作</div>
              <div className="card-sub">手动触发，每一步都可见、可控</div>
            </div>
          </div>
          <div className="quick-actions">
            <button type="button" className="quick-action" onClick={() => onNavigate('sync')}>
              <span className="quick-action-icon">
                <Icon name="sync" size={16} />
              </span>
              <span>
                <span className="quick-action-title">预览并执行同步</span>
                <span className="quick-action-sub" style={{ display: 'block' }}>
                  只重建变化模块，打印成本账单
                </span>
              </span>
            </button>
            <button type="button" className="quick-action" onClick={() => onNavigate('brief')}>
              <span className="quick-action-icon">
                <Icon name="brief" size={16} />
              </span>
              <span>
                <span className="quick-action-title">查看接手简报</span>
                <span className="quick-action-sub" style={{ display: 'block' }}>
                  ≤{overview.freshness.briefLines} 行，可复制给下一个 Agent
                </span>
              </span>
            </button>
            <button type="button" className="quick-action" onClick={() => onNavigate('summarize')}>
              <span className="quick-action-icon">
                <Icon name="archive" size={16} />
              </span>
              <span>
                <span className="quick-action-title">归档检查点</span>
                <span className="quick-action-sub" style={{ display: 'block' }}>
                  归档历史快照并重置基线到当前工作区
                </span>
              </span>
            </button>
            <button type="button" className="quick-action" onClick={() => onNavigate('modules')}>
              <span className="quick-action-icon">
                <Icon name="modules" size={16} />
              </span>
              <span>
                <span className="quick-action-title">浏览模块摘要</span>
                <span className="quick-action-sub" style={{ display: 'block' }}>
                  共 {overview.moduleCount} 个模块，{overview.staleCount} 个 stale
                </span>
              </span>
            </button>
          </div>
        </section>
      </div>

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <div className="card-title">模块概览</div>
            <div className="card-sub">点击任意模块查看摘要、导出符号与文件列表</div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNavigate('modules')}>
            查看全部 {modules.length} 个模块
            <Icon name="arrowRight" size={14} />
          </button>
        </div>
        {modules.length ? (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>模块</th>
                  <th>职责</th>
                  <th className="num-cell">文件</th>
                  <th className="num-cell">符号</th>
                  <th>来源</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {modules.slice(0, 8).map((m) => (
                  <tr key={m.module} className="clickable" onClick={() => onOpenModule(m)}>
                    <td>
                      <span className="module-key">{m.module}</span>
                    </td>
                    <td className="resp-cell">{m.responsibility}</td>
                    <td className="num-cell">{m.fileCount}</td>
                    <td className="num-cell">{m.symbols.length}</td>
                    <td>
                      <Badge variant={sourceBadgeVariant(m.source)}>{m.source}</Badge>
                    </td>
                    <td>{m.stale ? <Badge variant="red">stale</Badge> : <Badge variant="green">正常</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-state">还没有模块摘要。运行一次同步即可生成。</div>
        )}
      </section>
    </div>
  );
}
