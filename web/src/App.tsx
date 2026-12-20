import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import type { ModuleItem, Overview } from './types';
import {
  ErrorBanner,
  Icon,
  Modal,
  ModuleDetail,
  type IconName,
} from './components';
import Onboarding from './pages/Onboarding';
import Dashboard from './pages/Dashboard';
import SyncPage from './pages/SyncPage';
import BriefPage from './pages/BriefPage';
import SummarizePage from './pages/SummarizePage';
import ModulesPage from './pages/ModulesPage';
import SettingsPage from './pages/SettingsPage';

export type TabId = 'dashboard' | 'sync' | 'brief' | 'summarize' | 'modules' | 'settings';

const TABS: TabId[] = ['dashboard', 'sync', 'brief', 'summarize', 'modules', 'settings'];

function initialTab(): TabId {
  const hash = window.location.hash.replace(/^#\/?/, '') as TabId;
  return TABS.includes(hash) ? hash : 'dashboard';
}

const NAV: Array<{ id: TabId; label: string; icon: IconName; section: 'workspace' | 'manage' }> = [
  { id: 'dashboard', label: '概览', icon: 'dashboard', section: 'workspace' },
  { id: 'sync', label: '同步', icon: 'sync', section: 'workspace' },
  { id: 'brief', label: '接手简报', icon: 'brief', section: 'workspace' },
  { id: 'summarize', label: '归档与历史', icon: 'archive', section: 'workspace' },
  { id: 'modules', label: '模块', icon: 'modules', section: 'manage' },
  { id: 'settings', label: '设置', icon: 'settings', section: 'manage' },
];

interface ToastState {
  message: string;
  tone: 'success' | 'error';
}

export default function App() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<{ message: string; hint?: string } | null>(null);
  const [tab, setTabState] = useState<TabId>(initialTab);
  const [selectedModule, setSelectedModule] = useState<ModuleItem | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = window.localStorage.getItem('pstate-theme');
    if (saved === 'light' || saved === 'dark') return saved;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  const toastTimer = useRef<number | null>(null);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    window.localStorage.setItem('pstate-theme', theme);
  }, [theme]);

  const notify = useCallback((message: string, tone: 'success' | 'error' = 'success') => {
    setToast({ message, tone });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, []);

  const setTab = useCallback((next: TabId) => {
    setTabState(next);
    window.history.replaceState(null, '', `#${next}`);
  }, []);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const data = await api.overview();
      setOverview(data);
      setLoadError(null);
    } catch (err) {
      const error = err instanceof ApiError ? { message: err.message, hint: err.hint } : { message: (err as Error).message };
      if (isRefresh) notify(error.message, 'error');
      else setLoadError(error);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [notify]);

  useEffect(() => {
    void load(false);
  }, [load]);

  const refresh = useCallback(async () => {
    await load(true);
  }, [load]);

  const handleInitialized = async () => {
    notify('初始化完成，已生成项目状态');
    setTab('dashboard');
    await load(true);
  };

  if (loading && !overview) {
    return (
      <div className="loading-screen">
        <span className="spinner" />
        <span>正在读取项目状态…</span>
      </div>
    );
  }

  if (loadError && !overview) {
    return (
      <div className="loading-screen" style={{ padding: 24 }}>
        <div style={{ width: 'min(520px, 100%)' }}>
          <ErrorBanner error={loadError} />
          <div className="row" style={{ marginTop: 14, justifyContent: 'center' }}>
            <button type="button" className="btn btn-primary" onClick={() => void load(false)}>
              <Icon name="refresh" size={15} />
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!overview) return null;

  if (!overview.initialized) {
    return (
      <>
        <Onboarding overview={overview} onDone={() => void handleInitialized()} />
        {toast ? (
          <div className={`toast${toast.tone === 'error' ? ' error' : ''}`} role="status">
            <Icon name={toast.tone === 'error' ? 'warning' : 'check'} size={16} />
            <span>{toast.message}</span>
          </div>
        ) : null}
      </>
    );
  }

  const renderPage = () => {
    switch (tab) {
      case 'sync':
        return (
          <SyncPage
            overview={overview}
            onDone={refresh}
            onNavigate={setTab}
            notify={notify}
          />
        );
      case 'brief':
        return <BriefPage overview={overview} onNavigate={setTab} />;
      case 'summarize':
        return (
          <SummarizePage
            overview={overview}
            onDone={refresh}
            onNavigate={setTab}
            notify={notify}
          />
        );
      case 'modules':
        return <ModulesPage overview={overview} onOpenModule={setSelectedModule} />;
      case 'settings':
        return <SettingsPage overview={overview} onDone={refresh} notify={notify} />;
      case 'dashboard':
      default:
        return (
          <Dashboard
            overview={overview}
            onNavigate={setTab}
            onOpenModule={setSelectedModule}
            onRefresh={refresh}
            refreshing={refreshing}
          />
        );
    }
  };

  const navCount = (id: TabId): string | null => {
    if (id === 'summarize') return String(overview.history.length);
    if (id === 'modules') return String(overview.moduleCount);
    if (id === 'sync') return overview.freshness.changedCount ? String(overview.freshness.changedCount) : null;
    return null;
  };

  return (
    <>
      <div className="app-shell">
        <aside className="sidebar">
          <div className="brand">
            <span className="brand-mark">p</span>
            <div>
              <div className="brand-name">
                pstate <span className="brand-tag">local console</span>
              </div>
            </div>
          </div>

          <nav className="nav" aria-label="主导航">
            <div className="nav-label">工作区</div>
            {NAV.filter((item) => item.section === 'workspace').map((item) => {
              const count = navCount(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item${tab === item.id ? ' active' : ''}`}
                  onClick={() => setTab(item.id)}
                >
                  <Icon name={item.icon} size={17} />
                  <span>{item.label}</span>
                  {count ? <span className="nav-count">{count}</span> : null}
                </button>
              );
            })}
            <div className="nav-label" style={{ marginTop: 10 }}>
              管理
            </div>
            {NAV.filter((item) => item.section === 'manage').map((item) => {
              const count = navCount(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item${tab === item.id ? ' active' : ''}`}
                  onClick={() => setTab(item.id)}
                >
                  <Icon name={item.icon} size={17} />
                  <span>{item.label}</span>
                  {count ? <span className="nav-count">{count}</span> : null}
                </button>
              );
            })}
          </nav>

          <div className="sidebar-foot">
            <div className="project-card" title={overview.root}>
              <div className="project-card-label">当前项目</div>
              <div className="project-card-name">{overview.projectName}</div>
              <div className="project-card-path">{overview.root}</div>
            </div>
            <div className="sidebar-actions">
              <button
                type="button"
                className="icon-btn"
                onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
                aria-label={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
                title={theme === 'light' ? '切换到深色主题' : '切换到浅色主题'}
              >
                <Icon name={theme === 'light' ? 'moon' : 'sun'} size={16} />
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void refresh()}
                disabled={refreshing}
                style={{ flex: 1 }}
                title="重新读取状态"
              >
                <Icon name="refresh" size={14} />
                {refreshing ? '刷新中…' : '刷新'}
              </button>
            </div>
          </div>
        </aside>

        <main className="main">
          <div className="main-inner">{renderPage()}</div>
        </main>
      </div>

      {selectedModule ? (
        <Modal
          title={selectedModule.module}
          subtitle={selectedModule.responsibility}
          onClose={() => setSelectedModule(null)}
          wide
        >
          <ModuleDetail moduleItem={selectedModule} />
        </Modal>
      ) : null}

      {toast ? (
        <div className={`toast${toast.tone === 'error' ? ' error' : ''}`} role="status">
          <Icon name={toast.tone === 'error' ? 'warning' : 'check'} size={16} />
          <span>{toast.message}</span>
        </div>
      ) : null}
    </>
  );
}
