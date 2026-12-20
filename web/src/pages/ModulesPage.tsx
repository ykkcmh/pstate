import { useMemo, useState } from 'react';
import type { ModuleItem, OverviewInitialized } from '../types';
import { Badge, Icon, PageHeader, formatDateTime, sourceBadgeVariant } from '../components';

export default function ModulesPage({
  overview,
  onOpenModule,
}: {
  overview: OverviewInitialized;
  onOpenModule: (item: ModuleItem) => void;
}) {
  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const [staleOnly, setStaleOnly] = useState(false);

  const sources = useMemo(() => {
    const set = new Set(overview.modules.map((m) => m.source));
    return ['all', ...[...set].sort()];
  }, [overview.modules]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return overview.modules.filter((m) => {
      if (source !== 'all' && m.source !== source) return false;
      if (staleOnly && !m.stale) return false;
      if (!q) return true;
      return (
        m.module.toLowerCase().includes(q) ||
        m.responsibility.toLowerCase().includes(q) ||
        m.symbols.some((s) => s.toLowerCase().includes(q)) ||
        m.files.some((f) => f.toLowerCase().includes(q))
      );
    });
  }, [overview.modules, query, source, staleOnly]);

  return (
    <div className="page">
      <PageHeader
        title="模块"
        subtitle={`共 ${overview.moduleCount} 个模块，${overview.staleCount} 个 stale。点击任意行查看摘要正文、导出符号与纳入文件。`}
      />

      <section className="card card-pad">
        <div className="row" style={{ marginBottom: 14 }}>
          <div className="search-box">
            <Icon name="search" size={16} />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索模块路径、职责、符号或文件…"
              aria-label="搜索模块"
            />
          </div>
          <select className="select" style={{ width: 'auto', minWidth: 148 }} value={source} onChange={(e) => setSource(e.target.value)} aria-label="来源筛选">
            {sources.map((s) => (
              <option key={s} value={s}>
                {s === 'all' ? '全部来源' : `来源：${s}`}
              </option>
            ))}
          </select>
          <label className="check-row">
            <input type="checkbox" checked={staleOnly} onChange={(e) => setStaleOnly(e.target.checked)} />
            仅看 stale
          </label>
          <span className="muted small" style={{ marginLeft: 'auto' }}>
            显示 {filtered.length} / {overview.modules.length}
          </span>
        </div>

        {filtered.length ? (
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
                  <th>更新时间</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((m) => (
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
                    <td>
                      <div className="chip-row">
                        {m.stale ? <Badge variant="red">stale</Badge> : <Badge variant="green">正常</Badge>}
                        {!m.explored ? <Badge variant="gray">占位</Badge> : null}
                      </div>
                    </td>
                    <td className="muted small" style={{ whiteSpace: 'nowrap' }}>
                      {formatDateTime(m.updatedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="empty-state">没有匹配的模块。调整搜索词或筛选条件后再试。</div>
        )}
      </section>
    </div>
  );
}
