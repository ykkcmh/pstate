import { useState } from 'react';
import type { OverviewInitialized } from '../types';
import {
  Badge,
  Icon,
  PageHeader,
  Terminal,
  freshnessLabel,
  freshnessVariant,
} from '../components';
import type { TabId } from '../App';

export default function BriefPage({
  overview,
  onNavigate,
}: {
  overview: OverviewInitialized;
  onNavigate: (tab: TabId) => void;
}) {
  const [mode, setMode] = useState<'brief' | 'print'>('brief');
  const { freshness } = overview;
  const text = mode === 'brief' ? freshness.brief : freshness.printPrompt;
  const lineCount = mode === 'brief' ? freshness.briefLines : freshness.printLines;
  const title = mode === 'brief' ? 'pstate resume' : 'pstate resume --print';

  return (
    <div className="page">
      <PageHeader
        title="接手简报"
        subtitle="给下一个 Agent 或新同事的交接内容。resume 只读取与分析，不会自动同步、不会修改文件，也不会执行测试。"
        actions={
          <>
            <Badge variant={freshnessVariant(freshness.level)}>{freshnessLabel(freshness.level)}</Badge>
            <button type="button" className="btn btn-secondary" onClick={() => onNavigate('sync')}>
              <Icon name="sync" size={15} />
              去同步
            </button>
          </>
        }
      />

      {freshness.level === 'stale' ? (
        <div className="banner banner-warn">
          <Icon name="warning" size={18} />
          <div className="banner-text">
            当前任务相关模块有改动，摘要可能已过期。建议先运行 <code>pstate sync</code> 再交接；当前简报仍可查看，但新鲜度行会明确标注 stale。
          </div>
        </div>
      ) : null}

      <div className="row-between">
        <div className="segmented" role="tablist" aria-label="简报模式">
          <button type="button" className={mode === 'brief' ? 'active' : ''} onClick={() => setMode('brief')}>
            接手简报（≤300 行）
          </button>
          <button type="button" className={mode === 'print' ? 'active' : ''} onClick={() => setMode('print')}>
            启动提示 --print（≤30 行）
          </button>
        </div>
        <div className="row small muted">
          <span>{lineCount} 行</span>
          <span>·</span>
          <span>新鲜度：{freshness.level}</span>
        </div>
      </div>

      <section className="card card-pad">
        <div className="card-head">
          <div>
            <div className="card-title">{mode === 'brief' ? '接手简报' : '给新 Agent 的通用启动提示'}</div>
            <div className="card-sub">
              {mode === 'brief'
                ? '包含新鲜度、项目目标、当前任务、接手提示、失败测试线索、任务相关模块摘要与其他模块索引'
                : '可直接粘贴给新 Agent，包含阅读顺序、验证命令与手动同步提醒'}
            </div>
          </div>
        </div>
        <Terminal title={title} text={text} maxHeight={640} />
      </section>

      <div className="grid-2">
        <section className="card card-pad">
          <div className="card-title" style={{ marginBottom: 10 }}>
            简报里包含什么
          </div>
          <div className="task-list">
            <div className="task-row">
              <div className="task-key">新鲜度</div>
              <div className="task-val">从基线 commit 到当前工作区的变化，以及其中多少涉及当前任务模块</div>
            </div>
            <div className="task-row">
              <div className="task-key">任务上下文</div>
              <div className="task-val">项目目标、当前任务、下一步与验证命令</div>
            </div>
            <div className="task-row">
              <div className="task-key">接手线索</div>
              <div className="task-val">未提交文件、静态失败测试标记（.only / .failing / .skip 等）</div>
            </div>
            <div className="task-row">
              <div className="task-key">模块摘要</div>
              <div className="task-val">只展开任务相关模块；其余模块一行索引，避免全仓库重读</div>
            </div>
          </div>
        </section>
        <section className="card card-pad">
          <div className="card-title" style={{ marginBottom: 10 }}>
            推荐交接流程
          </div>
          <div className="stack small" style={{ gap: 10 }}>
            <div>
              <strong>1.</strong> 当前 Agent 改完代码后先运行 <code>pstate sync</code>，把变化吸收进摘要。
            </div>
            <div>
              <strong>2.</strong> 额度耗尽或任务告一段落时，运行 <code>pstate summarize</code> 归档检查点并更新任务状态。
            </div>
            <div>
              <strong>3.</strong> 新 Agent 先读简报或 <code>--print</code> 启动提示，只打开任务相关模块，运行验证命令复现失败，再继续「下一步」。
            </div>
            <div className="row" style={{ marginTop: 4 }}>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate('modules')}>
                <Icon name="modules" size={14} />
                浏览模块摘要
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate('summarize')}>
                <Icon name="archive" size={14} />
                归档检查点
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
