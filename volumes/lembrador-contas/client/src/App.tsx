import React, { useEffect, useState, useCallback, useRef, useMemo, lazy, Suspense } from 'react';
import {
  Wallet,
  Users,
  Layers,
  BarChart3,
  Bell,
  Sun,
  Moon,
  LogOut,
  CheckCircle2,
} from 'lucide-react';
import type {
  ActiveBillItem,
  BootstrapPayload,
  SessionInfo,
  SyncProgressEvent,
} from './types';
import { apiFetch, setCsrfToken, ApiError } from './lib/api';
import {
  currentRefPeriod,
  parseRefPeriod,
  normalizeRefPeriod,
  getBillDisplayPeriod,
  computeClosedPeriodsSet,
  formatPeriodShort,
  formatPeriodLong,
} from './lib/format';
import { WalletView } from './views/WalletView';
import { ClosedPeriodConfirmModal } from './components/ClosedPeriodConfirmModal';

const HouseholdView = lazy(() =>
  import('./views/HouseholdView').then(m => ({ default: m.HouseholdView }))
);
const CatalogAndSourcesView = lazy(() =>
  import('./views/CatalogAndSourcesView').then(m => ({ default: m.CatalogAndSourcesView }))
);
const ReportsAndSettingsView = lazy(() =>
  import('./views/ReportsAndSettingsView').then(m => ({ default: m.ReportsAndSettingsView }))
);
const NotificationsView = lazy(() =>
  import('./views/NotificationsView').then(m => ({ default: m.NotificationsView }))
);
const LoginView = lazy(() =>
  import('./views/LoginView').then(m => ({ default: m.LoginView }))
);
const BillDetailSheet = lazy(() =>
  import('./components/BillDetailSheet').then(m => ({ default: m.BillDetailSheet }))
);
const GuidedPayModal = lazy(() =>
  import('./components/GuidedPayModal').then(m => ({ default: m.GuidedPayModal }))
);
const SyncPipelineDrawer = lazy(() =>
  import('./components/SyncPipelineDrawer').then(m => ({ default: m.SyncPipelineDrawer }))
);

type MainTab = 'WALLET' | 'HOUSEHOLD' | 'CATALOG' | 'REPORTS' | 'NOTIFICATIONS';

const NAV_ITEMS: Array<{ id: MainTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'WALLET', label: 'Carteira', icon: Wallet },
  { id: 'HOUSEHOLD', label: 'Casa & Rateio', icon: Users },
  { id: 'CATALOG', label: 'Catálogo & Fontes', icon: Layers },
  { id: 'REPORTS', label: 'Relatórios', icon: BarChart3 },
  { id: 'NOTIFICATIONS', label: 'Notificações', icon: Bell },
];

const ViewFallback: React.FC = () => (
  <div className="py-16 flex items-center justify-center text-xs font-semibold text-[var(--wallet-muted)]">
    Carregando...
  </div>
);

function tabFromPathname(pathname: string): MainTab {
  if (pathname.startsWith('/users') || pathname.startsWith('/rateio')) return 'HOUSEHOLD';
  if (
    pathname.startsWith('/bills') ||
    pathname.startsWith('/tables') ||
    pathname.startsWith('/emails') ||
    pathname.startsWith('/apis') ||
    pathname.startsWith('/catalogo') ||
    pathname.startsWith('/fontes')
  ) {
    return 'CATALOG';
  }
  if (pathname.startsWith('/notificacoes') || pathname.startsWith('/notifications')) return 'NOTIFICATIONS';
  if (pathname.startsWith('/reports') || pathname.startsWith('/backup') || pathname.startsWith('/ajustes')) return 'REPORTS';
  if (pathname.startsWith('/app/')) {
    const segment = pathname.split('/')[2] || '';
    if (segment === 'fontes') return 'CATALOG';
    if (segment === 'ajustes') return 'REPORTS';
    if (segment === 'notificacoes') return 'NOTIFICATIONS';
    if (segment === 'casa') return 'HOUSEHOLD';
  }
  return 'WALLET';
}

function tabPath(tab: MainTab): string {
  switch (tab) {
    case 'HOUSEHOLD': return '/app/casa';
    case 'CATALOG': return '/app/fontes';
    case 'REPORTS': return '/app/ajustes';
    case 'NOTIFICATIONS': return '/app/notificacoes';
    default: return '/carteira';
  }
}

export const App: React.FC = () => {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('wallet-theme');
    return saved === 'light' ? 'light' : 'dark';
  });
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [data, setData] = useState<BootstrapPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<MainTab>(() =>
    tabFromPathname(window.location.pathname)
  );
  const changeTab = (tab: MainTab) => {
    setActiveTab(tab);
    const target = tabPath(tab);
    if (window.location.pathname !== target) {
      window.history.pushState({}, '', target);
    }
  };

  const [selectedPeriod, setSelectedPeriod] = useState<string>(() => currentRefPeriod());
  const [scopeUserId, setScopeUserId] = useState<string>('ALL');
  const initializedScopeForUserRef = useRef<string | null>(null);

  // Interactive modals / drawers
  const [selectedBillId, setSelectedBillId] = useState<string | null>(null);
  const [creatingBill, setCreatingBill] = useState(false);
  const [guidedQueue, setGuidedQueue] = useState<ActiveBillItem[] | null>(null);

  // Sync SSE state
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncRunning, setSyncRunning] = useState(false);
  const [syncEvents, setSyncEvents] = useState<SyncProgressEvent[]>([]);

  // Closed-period admin confirmation modal state
  const [closedConfirm, setClosedConfirm] = useState<{
    periods: string[];
    actionLabel: string;
    resolve: (confirmed: boolean) => void;
  } | null>(null);

  const requestClosedPeriodConfirmation = useCallback(
    (periods: string[], actionLabel: string): Promise<boolean> => {
      return new Promise(resolve => {
        setClosedConfirm({ periods, actionLabel, resolve });
      });
    },
    []
  );

  const closedPeriods = useMemo(() => {
    const computed = computeClosedPeriodsSet(data?.activeBills || []);
    return computed;
  }, [data?.activeBills]);

  // Toast feedback & cleanup refs
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncEventSourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (syncEventSourceRef.current) {
        syncEventSourceRef.current.close();
        syncEventSourceRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    localStorage.setItem('wallet-theme', theme);
  }, [theme]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast(cur => (cur === msg ? null : cur));
      toastTimerRef.current = null;
    }, 2800);
  }, []);

  const loadBootstrap = useCallback(async () => {
    setBootError(null);
    try {
      const sess = await apiFetch<SessionInfo>('/api/session');
      setCsrfToken(sess.csrfToken);
      setSession(sess);

      if (!sess.authenticated) {
        initializedScopeForUserRef.current = null;
        setScopeUserId('ALL');
        setData(null);
        setLoading(false);
        return;
      }

      const payload = await apiFetch<BootstrapPayload>('/api/bootstrap');
      setData(payload);

      const loggedInUserId = sess.user?._id || payload.session?.user?._id || null;
      const scopeKey = loggedInUserId || '__ANON__';
      const isInitialScopeLoad = initializedScopeForUserRef.current !== scopeKey;
      const defaultScope =
        loggedInUserId && payload.users.some(u => u._id === loggedInUserId)
          ? loggedInUserId
          : 'ALL';

      if (isInitialScopeLoad) {
        initializedScopeForUserRef.current = scopeKey;
        setScopeUserId(defaultScope);
        setSelectedPeriod(currentRefPeriod());
      }
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 401) {
        setBootError(null);
        setSession({
          authRequired: true,
          authDisabled: false,
          authenticated: false,
          user: null,
          isAdmin: false,
          actorName: '',
        });
      } else {
        setBootError(err instanceof Error ? err.message : 'Falha ao carregar a carteira.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshData = useCallback(async () => {
    setBootError(null);
    try {
      const payload = await apiFetch<BootstrapPayload>('/api/bootstrap');
      setData(payload);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 401) {
        await loadBootstrap();
      } else {
        setBootError(err instanceof Error ? err.message : 'Falha ao atualizar a carteira.');
      }
    }
  }, [loadBootstrap]);

  useEffect(() => {
    loadBootstrap();
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }
  }, [loadBootstrap]);

  // Optimistic 1-click Pay / Unpay (with closed-period admin confirmation).
  // Resolves true only when the toggle was actually persisted, so callers
  // (e.g. GuidedPayModal) never report false progress on failure/cancel.
  const handleTogglePaid = async (bill: ActiveBillItem): Promise<boolean> => {
    if (!data) return false;
    const isAdminCurrent = Boolean(
      session?.authDisabled ||
        data?.session?.authDisabled ||
        data?.session?.isAdmin ||
        session?.isAdmin
    );
    const period = getBillDisplayPeriod(bill);
    const isClosed = Boolean(period && closedPeriods.has(period));
    const nextPaid = bill.status !== 'PAID';

    let confirmClosedPeriod = false;
    if (isClosed) {
      if (!isAdminCurrent) {
        showToast('Período fechado. Apenas administradores podem alterar.');
        return false;
      }
      const actionLabel = nextPaid
        ? `Confirmar pagamento de "${bill.name}"`
        : `Estornar baixa de "${bill.name}" (reabrir como pendente)`;
      const confirmed = await requestClosedPeriodConfirmation([period], actionLabel);
      if (!confirmed) return false;
      confirmClosedPeriod = true;
    }

    const optimisticNow = new Date().toISOString();
    const actor = session?.actorName || 'Admin';

    const prevBills = data.activeBills;
    setData({
      ...data,
      activeBills: data.activeBills.map(b =>
        b._id === bill._id
          ? {
              ...b,
              status: nextPaid ? 'PAID' : 'UNPAID',
              paidAt: nextPaid ? optimisticNow : null,
              paidBy: nextPaid ? actor : '',
            }
          : b
      ),
    });

    try {
      const res = await apiFetch<{
        activeBill: ActiveBillItem;
        periodClosed?: boolean;
        period?: string;
      }>(`/api/active-bills/${bill._id}/toggle-paid`, {
        method: 'POST',
        body: JSON.stringify({ paid: nextPaid, confirmClosedPeriod }),
      });
      setData(cur =>
        cur
          ? {
              ...cur,
              activeBills: cur.activeBills.map(b =>
                b._id === bill._id ? { ...b, ...res.activeBill } : b
              ),
            }
          : cur
      );
      if (nextPaid && res.periodClosed && (res.period || period)) {
        const closedRef = res.period || period;
        showToast(
          `Período ${formatPeriodShort(closedRef)} fechado! Todas as contas pagas e protegidas.`
        );
      } else {
        showToast(
          nextPaid ? `✓ "${bill.name}" marcada como paga!` : `"${bill.name}" reaberta como pendente.`
        );
      }
      return true;
    } catch (err: unknown) {
      setData(cur => (cur ? { ...cur, activeBills: prevBills } : cur));
      showToast(err instanceof Error ? err.message : 'Erro ao atualizar pagamento.');
      return false;
    }
  };

  const handleSaveActiveBill = async (
    payload: Partial<ActiveBillItem> & { name: string },
    existingId?: string
  ): Promise<boolean> => {
    const isAdminCurrent = Boolean(
      session?.authDisabled ||
        data?.session?.authDisabled ||
        data?.session?.isAdmin ||
        session?.isAdmin
    );
    const existing = existingId
      ? (data?.activeBills || []).find(b => b._id === existingId) || null
      : null;
    const existingPeriod = existing ? getBillDisplayPeriod(existing) : '';
    const targetPeriod = getBillDisplayPeriod({
      dueDate: payload.dueDate !== undefined ? payload.dueDate : existing?.dueDate ?? null,
      referencePeriod:
        payload.referencePeriod !== undefined
          ? payload.referencePeriod
          : existing?.referencePeriod ?? '',
    });

    const affectedClosed = Array.from(
      new Set([existingPeriod, targetPeriod].filter(p => p && closedPeriods.has(p)))
    );

    let confirmClosedPeriod = false;
    if (affectedClosed.length > 0) {
      if (!isAdminCurrent) {
        throw new Error('Período fechado. Apenas administradores podem alterar.');
      }
      const actionLabel = existingId
        ? `Salvar alterações na fatura "${payload.name}"`
        : `Adicionar nova fatura "${payload.name}" em ${formatPeriodLong(targetPeriod)}`;
      const confirmed = await requestClosedPeriodConfirmation(affectedClosed, actionLabel);
      if (!confirmed) return false;
      confirmClosedPeriod = true;
    }

    if (existingId) {
      await apiFetch(`/api/active-bills/${existingId}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...payload, confirmClosedPeriod }),
      });
      showToast('Fatura atualizada!');
    } else {
      await apiFetch('/api/active-bills', {
        method: 'POST',
        body: JSON.stringify({ ...payload, confirmClosedPeriod }),
      });
      if (targetPeriod) setSelectedPeriod(targetPeriod);
      else if (payload.referencePeriod) setSelectedPeriod(payload.referencePeriod);
      showToast('Nova fatura adicionada na carteira!');
    }
    await refreshData();
    return true;
  };

  const handleDeleteActiveBill = async (id: string): Promise<boolean> => {
    const isAdminCurrent = Boolean(
      session?.authDisabled ||
        data?.session?.authDisabled ||
        data?.session?.isAdmin ||
        session?.isAdmin
    );
    const existing = (data?.activeBills || []).find(b => b._id === id) || null;
    const period = existing ? getBillDisplayPeriod(existing) : '';

    let confirmClosedPeriod = false;
    if (period && closedPeriods.has(period)) {
      if (!isAdminCurrent) {
        showToast('Período fechado. Apenas administradores podem alterar.');
        return false;
      }
      const confirmed = await requestClosedPeriodConfirmation(
        [period],
        `Excluir a fatura "${existing?.name || 'selecionada'}"`
      );
      if (!confirmed) return false;
      confirmClosedPeriod = true;
    }

    const url = confirmClosedPeriod
      ? `/api/active-bills/${id}?confirmClosedPeriod=true`
      : `/api/active-bills/${id}`;
    try {
      await apiFetch(url, { method: 'DELETE' });
      showToast('Lançamento removido.');
      await refreshData();
      return true;
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Falha ao excluir a fatura.');
      return false;
    }
  };

  const handleUploadPdf = async (id: string, file: File) => {
    const isAdminCurrent = Boolean(
      session?.authDisabled ||
        data?.session?.authDisabled ||
        data?.session?.isAdmin ||
        session?.isAdmin
    );
    const existing = (data?.activeBills || []).find(b => b._id === id) || null;
    const period = existing ? getBillDisplayPeriod(existing) : '';

    let confirmClosedPeriod = false;
    if (period && closedPeriods.has(period)) {
      if (!isAdminCurrent) {
        throw new Error('Período fechado. Apenas administradores podem alterar.');
      }
      const confirmed = await requestClosedPeriodConfirmation(
        [period],
        `Anexar ou substituir o PDF da fatura "${existing?.name || 'selecionada'}"`
      );
      if (!confirmed) return;
      confirmClosedPeriod = true;
    }

    const fd = new FormData();
    fd.append('pdfFile', file);
    const url = confirmClosedPeriod
      ? `/api/active-bills/${id}/pdf?confirmClosedPeriod=true`
      : `/api/active-bills/${id}/pdf`;
    await apiFetch(url, {
      method: 'POST',
      body: fd,
    });
    showToast('Fatura PDF anexada com sucesso!');
    await refreshData();
  };

  const handleTriggerSync = async (targetPeriod?: string) => {
    if (syncRunning) return;
    const normalizedTarget =
      targetPeriod && targetPeriod !== 'ALL' ? normalizeRefPeriod(targetPeriod) : null;

    let confirmClosedPeriod = false;
    if (normalizedTarget && closedPeriods.has(normalizedTarget)) {
      const isAdminCurrent = Boolean(
        session?.authDisabled ||
          data?.session?.authDisabled ||
          data?.session?.isAdmin ||
          session?.isAdmin
      );
      if (!isAdminCurrent) {
        showToast('Período fechado. Apenas administradores podem sincronizar.');
        return;
      }
      const confirmed = await requestClosedPeriodConfirmation(
        [normalizedTarget],
        `Reprocessar/sincronizar faturas do período fechado ${formatPeriodLong(normalizedTarget)}`
      );
      if (!confirmed) return;
      confirmClosedPeriod = true;
    }

    setSyncOpen(true);
    setSyncRunning(true);
    setSyncEvents([]);

    const parsedTarget = normalizedTarget ? parseRefPeriod(normalizedTarget) : null;
    const explicitPeriods = parsedTarget
      ? (() => {
          const prevDate = new Date(parsedTarget.year, parsedTarget.month - 2, 1);
          return [
            { month: prevDate.getMonth(), year: prevDate.getFullYear() },
            { month: parsedTarget.month - 1, year: parsedTarget.year },
          ];
        })()
      : null;

    if (typeof EventSource !== 'undefined') {
      syncEventSourceRef.current?.close();
      const params = new URLSearchParams();
      if (explicitPeriods) params.set('periods', JSON.stringify(explicitPeriods));
      if (confirmClosedPeriod) params.set('confirmClosedPeriod', 'true');
      const qs = params.toString();
      const streamUrl = qs ? `/api/sync/stream?${qs}` : '/api/sync/stream';
      const es = new EventSource(streamUrl);
      syncEventSourceRef.current = es;
      es.onmessage = ev => {
        try {
          const parsed = JSON.parse(ev.data) as SyncProgressEvent;
          setSyncEvents(prev => [...prev, parsed]);
          if (parsed.stage === 'completed' || parsed.stage === 'error') {
            es.close();
            if (syncEventSourceRef.current === es) syncEventSourceRef.current = null;
            setSyncRunning(false);
            refreshData();
          }
        } catch {
          // ignore malformed chunk
        }
      };
      es.onerror = () => {
        es.close();
        if (syncEventSourceRef.current === es) syncEventSourceRef.current = null;
        setSyncEvents(prev => [...prev, { stage: 'error', message: 'Conexão com o servidor perdida durante a sincronização.' }]);
        setSyncRunning(false);
        refreshData();
      };
    } else {
      const bodyPayload: Record<string, unknown> = {};
      if (explicitPeriods) bodyPayload.periods = explicitPeriods;
      if (confirmClosedPeriod) bodyPayload.confirmClosedPeriod = true;
      apiFetch('/api/sync', {
        method: 'POST',
        body: Object.keys(bodyPayload).length > 0 ? JSON.stringify(bodyPayload) : undefined,
      })
        .then(() => {
          setSyncEvents([{ stage: 'completed', processedCount: 0 }]);
        })
        .catch(err => {
          setSyncEvents([{ stage: 'error', message: err.message }]);
        })
        .finally(() => {
          setSyncRunning(false);
          refreshData();
        });
    }
  };

  const handleSaveUser = async (
    payload: { name: string; email: string; admin: boolean; status: 'ACTIVE' | 'INACTIVE' },
    id?: string
  ) => {
    if (id) {
      await apiFetch(`/api/users/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
    } else {
      await apiFetch('/api/users', { method: 'POST', body: JSON.stringify(payload) });
    }
    showToast('Morador salvo!');
    await refreshData();
  };

  const handleDeleteUser = async (id: string) => {
    await apiFetch(`/api/users/${id}`, { method: 'DELETE' });
    if (scopeUserId === id) setScopeUserId('ALL');
    showToast('Morador removido.');
    await refreshData();
  };

  const handleLogout = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    await loadBootstrap();
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--wallet-bg)]">
        <div className="flex flex-col items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-violet-600/20 border border-violet-500/40 flex items-center justify-center animate-pulse">
            <Wallet className="w-6 h-6 text-violet-400" />
          </div>
          <span className="text-xs font-semibold text-[var(--wallet-muted)]">
            Carregando sua carteira...
          </span>
        </div>
      </div>
    );
  }

  if (session?.authRequired && !session.authenticated) {
    return (
      <Suspense fallback={<ViewFallback />}>
        <LoginView
          onLoggedIn={sess => {
            setCsrfToken(sess.csrfToken);
            setSession(sess);
            setLoading(true);
            loadBootstrap();
          }}
        />
      </Suspense>
    );
  }

  const activeBills = data?.activeBills || [];
  const users = data?.users || [];
  const bills = data?.bills || [];
  const isAdmin = Boolean(
    session?.authDisabled ||
    data?.session?.authDisabled ||
    data?.session?.isAdmin ||
    session?.isAdmin
  );
  const selectedBill = selectedBillId
    ? activeBills.find(b => b._id === selectedBillId) || null
    : null;

  return (
    <div className="min-h-screen pb-24 md:pb-10 bg-[var(--wallet-bg)] text-[var(--wallet-text)]">
      {bootError && (
        <div className="max-w-5xl mx-auto px-4 pt-4">
          <div className="rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs px-4 py-3 flex items-center justify-between gap-3">
            <span>{bootError}</span>
            <button type="button" onClick={() => loadBootstrap()} className="px-3 py-1.5 rounded-xl bg-rose-500 text-white font-bold cursor-pointer">
              Tentar novamente
            </button>
          </div>
        </div>
      )}
      {/* Top App Bar */}
      <header className="sticky top-0 z-30 backdrop-blur-xl bg-[var(--wallet-bg)]/80 border-b border-[var(--wallet-border)] no-print">
        <div className="max-w-5xl mx-auto px-4 h-16 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-2xl bg-gradient-to-br from-violet-600 to-fuchsia-600 text-white flex items-center justify-center shadow-md shadow-violet-600/25">
              <Wallet className="w-4 h-4" />
            </div>
            <div>
              <div className="text-sm font-black tracking-tight leading-none">
                Lembrador de Contas
              </div>
              <div className="text-[11px] text-[var(--wallet-muted)] mt-0.5">
                {session?.authDisabled
                  ? 'Modo local · Administrador'
                  : session?.user?.name || session?.user?.email}
              </div>
            </div>
          </div>

          {/* Desktop Navigation Pills */}
          <nav className="hidden md:flex items-center gap-1 bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-1 rounded-2xl">
            {NAV_ITEMS.map(item => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => changeTab(item.id)}
                  className={`px-3.5 py-1.5 rounded-xl text-xs font-bold flex items-center gap-2 transition cursor-pointer ${
                    active
                      ? 'bg-violet-600 text-white shadow-xs'
                      : 'text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Theme + Logout Controls */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setTheme(t => (t === 'dark' ? 'light' : 'dark'))}
              className="p-2.5 rounded-2xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] hover:border-violet-400 transition cursor-pointer"
              title="Alternar tema Claro / Escuro"
            >
              {theme === 'dark' ? (
                <Sun className="w-4 h-4 text-amber-400" />
              ) : (
                <Moon className="w-4 h-4 text-violet-600" />
              )}
            </button>

            {session?.authRequired && session.authenticated && (
              <button
                type="button"
                onClick={handleLogout}
                className="p-2.5 rounded-2xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] hover:border-rose-400 text-[var(--wallet-muted)] hover:text-rose-400 transition cursor-pointer"
                title="Sair"
              >
                <LogOut className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="max-w-5xl mx-auto px-4 pt-5">
        {syncOpen && (
          <Suspense fallback={null}>
            <SyncPipelineDrawer
              open={syncOpen}
              running={syncRunning}
              events={syncEvents}
              onClose={() => setSyncOpen(false)}
            />
          </Suspense>
        )}

        {activeTab === 'WALLET' && (
          <WalletView
            activeBills={activeBills}
            closedPeriods={closedPeriods}
            users={users}
            configuredCount={bills.length}
            selectedPeriod={selectedPeriod}
            onSelectPeriod={setSelectedPeriod}
            scopeUserId={scopeUserId}
            onSelectScopeUser={setScopeUserId}
            isAdmin={isAdmin}
            syncing={syncRunning}
            onSync={handleTriggerSync}
            onTogglePaid={handleTogglePaid}
            onOpenBill={b => {
              setCreatingBill(false);
              setSelectedBillId(b._id);
            }}
            onNewBill={() => {
              setSelectedBillId(null);
              setCreatingBill(true);
            }}
            onStartGuidedPay={list => setGuidedQueue(list)}
          />
        )}

        {activeTab === 'HOUSEHOLD' && (
          <Suspense fallback={<ViewFallback />}>
            <HouseholdView
              activeBills={activeBills}
              closedPeriods={closedPeriods}
              users={users}
              selectedPeriod={selectedPeriod}
              onSelectPeriod={setSelectedPeriod}
              isAdmin={isAdmin}
              onSaveUser={handleSaveUser}
              onDeleteUser={handleDeleteUser}
              onSelectScopeAndGoWallet={uid => {
                setScopeUserId(uid);
                changeTab('WALLET');
              }}
            />
          </Suspense>
        )}

        {activeTab === 'CATALOG' && (
          <Suspense fallback={<ViewFallback />}>
            <CatalogAndSourcesView
              bills={bills}
              tables={data?.sources.tables || []}
              emails={data?.sources.emails || []}
              apis={data?.sources.apis || []}
              users={users}
              dataParsers={data?.enums?.dataParser || { CPFL_EMAIL: 'cpflEmailParser', CORSAN_EMAIL: 'corsanEmailParser' }}
              corsanOAuth={data?.sources.corsanOAuth}
              isAdmin={isAdmin}
              onRefresh={refreshData}
            />
          </Suspense>
        )}

        {activeTab === 'REPORTS' && (
          <Suspense fallback={<ViewFallback />}>
            <ReportsAndSettingsView
              users={users}
              isAdmin={isAdmin}
              vapidPublicKey={session?.vapidPublicKey}
              onRefreshBootstrap={refreshData}
              onOpenNotifications={() => changeTab('NOTIFICATIONS')}
            />
          </Suspense>
        )}

        {activeTab === 'NOTIFICATIONS' && (
          <Suspense fallback={<ViewFallback />}>
            <NotificationsView
              bills={bills}
              isAdmin={isAdmin}
              vapidPublicKey={session?.vapidPublicKey}
              onShowToast={showToast}
            />
          </Suspense>
        )}
      </main>

      {/* Mobile Native Bottom Tab Bar */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 z-40 backdrop-blur-xl bg-[var(--wallet-surface)]/90 border-t border-[var(--wallet-border-strong)] px-2 pb-[env(safe-area-inset-bottom)] no-print">
        <div className="grid grid-cols-5 h-16">
          {NAV_ITEMS.map(item => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex flex-col items-center justify-center gap-1 text-[11px] font-bold transition cursor-pointer ${
                  active ? 'text-violet-400' : 'text-[var(--wallet-muted)]'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span>{item.label.split(' ')[0]}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Slide-Over / Bottom Sheet for Bill Details, PDF & PIX */}
      {(selectedBill || creatingBill) && (
        <Suspense fallback={null}>
          <BillDetailSheet
            bill={selectedBill}
            isNew={creatingBill}
            defaultPeriod={selectedPeriod === 'ALL' ? currentRefPeriod() : selectedPeriod}
            closedPeriods={closedPeriods}
            users={users}
            availablePdfs={data?.sources.availablePdfs || []}
            isAdmin={isAdmin}
            onClose={() => {
              setSelectedBillId(null);
              setCreatingBill(false);
            }}
            onTogglePaid={handleTogglePaid}
            onSave={handleSaveActiveBill}
            onDelete={handleDeleteActiveBill}
            onUploadPdf={handleUploadPdf}
          />
        </Suspense>
      )}

      {/* Closed Period Admin Confirmation Modal */}
      {closedConfirm && (
        <ClosedPeriodConfirmModal
          periods={closedConfirm.periods}
          actionLabel={closedConfirm.actionLabel}
          onCancel={() => {
            const resolver = closedConfirm.resolve;
            setClosedConfirm(null);
            resolver(false);
          }}
          onConfirm={() => {
            const resolver = closedConfirm.resolve;
            setClosedConfirm(null);
            resolver(true);
          }}
        />
      )}

      {/* Guided Pay Flow Modal */}
      {guidedQueue && (
        <Suspense fallback={null}>
          <GuidedPayModal
            bills={guidedQueue}
            users={users}
            scopeUserId={scopeUserId}
            onClose={() => setGuidedQueue(null)}
            onPayBill={handleTogglePaid}
          />
        </Suspense>
      )}

      {/* Floating Feedback Toast */}
      {toast && (
        <div aria-live="polite" role="status" className="fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-full bg-[var(--wallet-text)] text-[var(--wallet-bg)] text-xs font-extrabold shadow-2xl flex items-center gap-2 animate-sheet-up">
          <CheckCircle2 className="w-4 h-4 text-emerald-500" />
          {toast}
        </div>
      )}
    </div>
  );
};
