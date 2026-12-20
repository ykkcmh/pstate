import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FreshnessLevel, HistoryEntry, ModuleItem } from './types';

export type IconName =
  | 'dashboard'
  | 'sync'
  | 'brief'
  | 'archive'
  | 'modules'
  | 'settings'
  | 'refresh'
  | 'play'
  | 'eye'
  | 'copy'
  | 'check'
  | 'warning'
  | 'search'
  | 'moon'
  | 'sun'
  | 'close'
  | 'arrowRight'
  | 'bolt'
  | 'folder'
  | 'file'
  | 'layers'
  | 'clock'
  | 'info'
  | 'external';

const ICON_PATHS: Record<IconName, ReactNode> = {
  dashboard: (
    <>
      <rect x="3" y="3" width="7" height="9" rx="1.5" />
      <rect x="14" y="3" width="7" height="5" rx="1.5" />
      <rect x="14" y="12" width="7" height="9" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
    </>
  ),
  sync: (
    <>
      <path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.5" />
      <path d="M20 4v4.5h-4.5" />
      <path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.5" />
      <path d="M4 20v-4.5h4.5" />
    </>
  ),
  brief: (
    <>
      <path d="M6 3h9l4 4v14H6z" />
      <path d="M15 3v4h4" />
      <path d="M9 12h7M9 16h7M9 8h3" />
    </>
  ),
  archive: (
    <>
      <rect x="3" y="4" width="18" height="5" rx="1.5" />
      <path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9" />
      <path d="M10 13h4" />
    </>
  ),
  modules: (
    <>
      <path d="M12 3 3 8l9 5 9-5-9-5Z" />
      <path d="m3 13 9 5 9-5" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4 1Z" />
    </>
  ),
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.9-3.5L4 9" />
      <path d="M4 4v5h5" />
      <path d="M4 13a8 8 0 0 0 14.9 3.5L20 15" />
      <path d="M20 20v-5h-5" />
    </>
  ),
  play: <path d="M7 4.5v15l12-7.5-12-7.5Z" />,
  eye: (
    <>
      <path d="M2.5 12s3.5-7 9.5-7 9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
    </>
  ),
  check: <path d="m4 12.5 5 5L20 6.5" />,
  warning: (
    <>
      <path d="M12 3 2.8 19a1.3 1.3 0 0 0 1.1 2h16.2a1.3 1.3 0 0 0 1.1-2L12 3Z" />
      <path d="M12 9v4.5M12 17h.01" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </>
  ),
  moon: <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6 6 18" />,
  arrowRight: <path d="M5 12h14M13 6l6 6-6 6" />,
  bolt: <path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z" />,
  folder: <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z" />,
  file: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </>
  ),
  layers: (
    <>
      <path d="M12 3 3 8l9 5 9-5-9-5Z" />
      <path d="m3 12 9 5 9-5M3 16l9 5 9-5" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3.5 2" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
  external: (
    <>
      <path d="M14 4h6v6M20 4l-9 9" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </>
  ),
};

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}

export function Badge({
  variant = 'gray',
  children,
}: {
  variant?: 'green' | 'amber' | 'red' | 'blue' | 'purple' | 'teal' | 'gray';
  children: ReactNode;
}) {
  return <span className={`badge badge-${variant}`}>{children}</span>;
}

export function sourceBadgeVariant(source: string): 'teal' | 'blue' | 'amber' | 'gray' | 'purple' {
  switch (source) {
    case 'harvest':
      return 'teal';
    case 'llm':
      return 'purple';
    case 'skeleton':
      return 'amber';
    case 'placeholder':
      return 'gray';
    default:
      return 'blue';
  }
}

export function freshnessVariant(level: FreshnessLevel): 'green' | 'amber' | 'red' {
  if (level === 'fresh') return 'green';
  if (level === 'facts-behind') return 'amber';
  return 'red';
}

export function freshnessLabel(level: FreshnessLevel): string {
  if (level === 'fresh') return 'fresh · 新鲜';
  if (level === 'facts-behind') return 'facts-behind · 部分落后';
  return 'stale · 已过期';
}

export function formatNumber(n: number): string {
  return new Intl.NumberFormat('en-US').format(n);
}

export function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '未知时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function shortHash(hash: string | null | undefined, length = 7): string {
  if (!hash) return '—';
  return hash.length > length ? hash.slice(0, length) : hash;
}

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle ? <p className="page-sub">{subtitle}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function ErrorBanner({ error }: { error: { message: string; hint?: string } | string | null }) {
  if (!error) return null;
  const message = typeof error === 'string' ? error : error.message;
  const hint = typeof error === 'string' ? undefined : error.hint;
  return (
    <div className="banner banner-error" role="alert">
      <Icon name="warning" size={18} />
      <div>
        <div className="banner-title">{message}</div>
        {hint ? <div className="banner-text">{hint}</div> : null}
      </div>
    </div>
  );
}

export function InfoBanner({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warn' | 'success' }) {
  return (
    <div className={`banner banner-${tone}`}>
      <Icon name={tone === 'warn' ? 'warning' : tone === 'success' ? 'check' : 'info'} size={18} />
      <div className="banner-text">{children}</div>
    </div>
  );
}

export function CopyButton({ text, label = '复制', small = false }: { text: string; label?: string; small?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, []);

  const copy = async () => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement('textarea');
        area.value = text;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        document.body.removeChild(area);
      }
      setCopied(true);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button type="button" className={`btn btn-secondary${small ? ' btn-sm' : ''}`} onClick={copy}>
      <Icon name={copied ? 'check' : 'copy'} size={15} />
      {copied ? '已复制' : label}
    </button>
  );
}

export function Terminal({
  title = 'terminal',
  text,
  copyable = true,
  maxHeight,
}: {
  title?: string;
  text: string;
  copyable?: boolean;
  maxHeight?: number;
}) {
  return (
    <div className="terminal">
      <div className="terminal-head">
        <span className="terminal-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="terminal-title">{title}</span>
        {copyable ? <CopyButton text={text} label="复制输出" small /> : <span />}
      </div>
      <pre style={maxHeight ? { maxHeight } : undefined}>{text}</pre>
    </div>
  );
}

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  wide = false,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose} role="presentation">
      <div
        className={`modal-card${wide ? ' modal-wide' : ''}`}
        onMouseDown={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
      >
        <div className="modal-head">
          <div>
            <h2>{title}</h2>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="close" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

export function ModuleDetail({ moduleItem }: { moduleItem: ModuleItem }) {
  return (
    <div className="module-detail">
      <div className="chip-row">
        <Badge variant={sourceBadgeVariant(moduleItem.source)}>来源 {moduleItem.source}</Badge>
        {moduleItem.stale ? <Badge variant="red">stale</Badge> : <Badge variant="green">符号校验通过</Badge>}
        <Badge variant="gray">{moduleItem.fileCount} 文件</Badge>
        <Badge variant="gray">{moduleItem.symbols.length} 符号</Badge>
        {moduleItem.explored ? <Badge variant="blue">已探索</Badge> : <Badge variant="gray">占位</Badge>}
      </div>
      <div className="kv-grid">
        <div>
          <span className="kv-label">摘要文件</span>
          <code>{moduleItem.summaryFile}</code>
        </div>
        <div>
          <span className="kv-label">更新时间</span>
          <span>{formatDateTime(moduleItem.updatedAt)}</span>
        </div>
        <div>
          <span className="kv-label">inputHash</span>
          <code>{shortHash(moduleItem.inputHash, 12)}</code>
        </div>
      </div>
      <div>
        <div className="section-label">导出符号</div>
        {moduleItem.symbols.length ? (
          <div className="tag-list">
            {moduleItem.symbols.map((s) => (
              <code className="tag" key={s}>
                {s}
              </code>
            ))}
          </div>
        ) : (
          <div className="muted">（无导出符号）</div>
        )}
      </div>
      <div>
        <div className="section-label">模块文件（{moduleItem.files.length}）</div>
        <div className="file-list">
          {moduleItem.files.map((f) => (
            <div className="file-row" key={f}>
              <Icon name="file" size={14} />
              <span>{f}</span>
            </div>
          ))}
        </div>
      </div>
      <div>
        <div className="section-label">摘要内容</div>
        {moduleItem.summary ? (
          <pre className="code-block">{moduleItem.summary}</pre>
        ) : (
          <div className="muted">摘要文件缺失；运行一次 sync 可自愈。</div>
        )}
      </div>
    </div>
  );
}

export function HistoryList({
  entries,
  onOpen,
}: {
  entries: HistoryEntry[];
  onOpen: (entry: HistoryEntry) => void;
}) {
  if (!entries.length) {
    return <div className="empty-state">还没有检查点。运行一次归档后，历史快照会出现在这里。</div>;
  }
  return (
    <div className="timeline">
      {entries.map((entry) => (
        <button type="button" className="timeline-item" key={entry.name} onClick={() => onOpen(entry)}>
          <span className="timeline-dot" aria-hidden="true" />
          <span className="timeline-body">
            <span className="timeline-title">
              <code>{entry.checkpoint}</code>
              {entry.baseline?.commit ? <Badge variant="blue">commit {shortHash(entry.baseline.commit)}</Badge> : <Badge variant="gray">工作区快照</Badge>}
            </span>
            <span className="timeline-sub">
              {formatDateTime(entry.archivedAt)}
              {entry.task?.current ? ` · 当前任务：${entry.task.current}` : ''}
              {entry.task?.next ? ` · 下一步：${entry.task.next}` : ''}
            </span>
          </span>
          <span className="timeline-action">
            查看快照
            <Icon name="arrowRight" size={14} />
          </span>
        </button>
      ))}
    </div>
  );
}
