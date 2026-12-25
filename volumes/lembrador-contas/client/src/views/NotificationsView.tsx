import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  Bell,
  BellOff,
  BellRing,
  Clock,
  Calendar,
  Filter,
  Smartphone,
  Send,
  Play,
  Save,
  Trash2,
  Edit3,
  Check,
  X,
  Moon,
  Sparkles,
  AlertTriangle,
  History,
  Layers,
  Globe,
  User as UserIcon,
  Plus,
  RefreshCw,
} from 'lucide-react';
import type {
  ConfiguredBill,
  NotificationDevice,
  NotificationHistoryItem,
  NotificationPreferences,
  NotificationPreview,
  NotificationSettingsResponse,
  PaymentType,
} from '../types';
import { apiFetch } from '../lib/api';
import { formatBRL } from '../lib/format';

interface NotificationsViewProps {
  bills: ConfiguredBill[];
  isAdmin: boolean;
  vapidPublicKey: string | null | undefined;
  onShowToast: (msg: string) => void;
}

const LEAD_DAY_PRESETS = [15, 10, 7, 5, 3, 2, 1];
const WEEKDAYS = [
  { value: 0, short: 'Dom', full: 'Domingo' },
  { value: 1, short: 'Seg', full: 'Segunda-feira' },
  { value: 2, short: 'Ter', full: 'Terça-feira' },
  { value: 3, short: 'Qua', full: 'Quarta-feira' },
  { value: 4, short: 'Qui', full: 'Quinta-feira' },
  { value: 5, short: 'Sex', full: 'Sexta-feira' },
  { value: 6, short: 'Sáb', full: 'Sábado' },
];

const PAYMENT_OPTIONS: Array<{ id: PaymentType; label: string }> = [
  { id: 'PIX', label: 'PIX' },
  { id: 'DINHEIRO', label: 'Dinheiro' },
];

function urlB64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function detectFriendlyDeviceName(): string {
  if (typeof navigator === 'undefined') return 'Navegador';
  const ua = navigator.userAgent || '';
  const browser = /Edg\//i.test(ua)
    ? 'Edge'
    : /Chrome\//i.test(ua)
      ? 'Chrome'
      : /Firefox\//i.test(ua)
        ? 'Firefox'
        : /Safari\//i.test(ua)
          ? 'Safari'
          : 'Navegador';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Dispositivo';
  return `${browser} — ${os}`;
}

function formatDateTimeBR(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function reasonBadgeClass(reason: string): string {
  switch (reason) {
    case 'OVERDUE':
    case 'SYNC_FAILED':
      return 'bg-rose-500/15 text-rose-400 border-rose-500/30';
    case 'DUE_TODAY':
      return 'bg-amber-500/15 text-amber-400 border-amber-500/30';
    case 'UPCOMING_DUE':
    case 'DIGEST':
      return 'bg-violet-500/15 text-violet-400 border-violet-500/30';
    case 'SHARED_BILL_PAID':
    case 'PERIOD_CLOSED':
    case 'BILL_SYNCED':
      return 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30';
    default:
      return 'bg-sky-500/15 text-sky-400 border-sky-500/30';
  }
}

interface ToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}

const ToggleSwitch: React.FC<ToggleSwitchProps> = ({ checked, onChange, ariaLabel, disabled }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={ariaLabel}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition cursor-pointer disabled:opacity-40 ${
      checked ? 'bg-violet-600' : 'bg-[var(--wallet-border-strong)]'
    }`}
  >
    <span
      className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
        checked ? 'translate-x-6' : 'translate-x-1'
      }`}
    />
  </button>
);

export const NotificationsView: React.FC<NotificationsViewProps> = ({
  bills,
  isAdmin,
  vapidPublicKey,
  onShowToast,
}) => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [editScope, setEditScope] = useState<'USER' | 'GLOBAL'>('USER');
  const [userPrefs, setUserPrefs] = useState<NotificationPreferences | null>(null);
  const [globalPrefs, setGlobalPrefs] = useState<NotificationPreferences | null>(null);
  const [dirty, setDirty] = useState(false);

  const [devices, setDevices] = useState<NotificationDevice[]>([]);
  const [history, setHistory] = useState<NotificationHistoryItem[]>([]);
  const [preview, setPreview] = useState<NotificationPreview | null>(null);
  const [vapidConfigured, setVapidConfigured] = useState(false);
  const [serverVapidKey, setServerVapidKey] = useState<string | null>(null);
  const [canEditGlobal, setCanEditGlobal] = useState(false);

  const [currentEndpoint, setCurrentEndpoint] = useState<string>('');
  const [newDeviceLabel, setNewDeviceLabel] = useState<string>(() => detectFriendlyDeviceName());
  const [subscribing, setSubscribing] = useState(false);
  const [testingPush, setTestingPush] = useState(false);
  const [triggeringCheck, setTriggeringCheck] = useState(false);
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [customDayInput, setCustomDayInput] = useState('');
  const [newTimeInput, setNewTimeInput] = useState('18:00');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activePrefs = editScope === 'GLOBAL' && globalPrefs ? globalPrefs : userPrefs;
  const effectiveVapidKey = vapidPublicKey || serverVapidKey;

  const detectCurrentEndpoint = useCallback(async (): Promise<string> => {
    try {
      if ('serviceWorker' in navigator && 'PushManager' in window) {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub?.endpoint) {
          setCurrentEndpoint(sub.endpoint);
          return sub.endpoint;
        }
      }
    } catch {
      // ignore
    }
    return '';
  }, []);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const ep = await detectCurrentEndpoint();
      const qs = ep ? `?endpoint=${encodeURIComponent(ep)}` : '';
      const res = await apiFetch<NotificationSettingsResponse>(`/api/notifications/settings${qs}`);
      setUserPrefs(res.preferences);
      setGlobalPrefs(res.globalPreferences);
      setDevices(res.devices || []);
      setHistory(res.history || []);
      setPreview(res.preview || null);
      setVapidConfigured(Boolean(res.vapidConfigured));
      setServerVapidKey(res.vapidPublicKey || null);
      setCanEditGlobal(Boolean(res.canEditGlobal));
      setDirty(false);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Falha ao carregar configurações de notificação.');
    } finally {
      setLoading(false);
    }
  }, [detectCurrentEndpoint]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const updateActivePrefs = useCallback(
    (updater: (prev: NotificationPreferences) => NotificationPreferences) => {
      if (editScope === 'GLOBAL') {
        setGlobalPrefs(prev => (prev ? updater(prev) : prev));
      } else {
        setUserPrefs(prev => (prev ? updater(prev) : prev));
      }
      setDirty(true);
    },
    [editScope]
  );

  const handleSave = async () => {
    if (!activePrefs) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{
        saved: boolean;
        preferences: NotificationPreferences;
        preview: NotificationPreview;
      }>('/api/notifications/settings', {
        method: 'PUT',
        body: JSON.stringify({
          scope: editScope,
          preferences: activePrefs,
        }),
      });
      if (editScope === 'GLOBAL') {
        setGlobalPrefs(res.preferences);
      } else {
        setUserPrefs(res.preferences);
        setPreview(res.preview);
      }
      setDirty(false);
      onShowToast(
        editScope === 'GLOBAL'
          ? 'Padrão global de notificações salvo!'
          : 'Preferências de notificação salvas!'
      );
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Erro ao salvar preferências.');
    } finally {
      setSaving(false);
    }
  };

  const handleQuickMute = (hours: number | null) => {
    if (hours === null) {
      updateActivePrefs(p => ({ ...p, enabled: true, mutedUntil: null }));
    } else {
      const until = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
      updateActivePrefs(p => ({ ...p, mutedUntil: until }));
    }
  };

  const handleSubscribeDevice = async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      onShowToast('Este navegador não suporta Web Push.');
      return;
    }
    if (!effectiveVapidKey) {
      onShowToast('VAPID_PUBLIC_KEY não configurada no servidor.');
      return;
    }
    setSubscribing(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        onShowToast('Permissão de notificação negada no navegador.');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const appKey = urlB64ToUint8Array(effectiveVapidKey);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey as unknown as BufferSource,
      });
      await apiFetch('/api/notifications/push/register', {
        method: 'POST',
        body: JSON.stringify({
          subscription: sub,
          deviceLabel: newDeviceLabel.trim() || detectFriendlyDeviceName(),
        }),
      });
      setCurrentEndpoint(sub.endpoint);
      onShowToast('Notificações ativadas neste dispositivo!');
      await loadSettings();
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Falha ao ativar notificações.');
    } finally {
      setSubscribing(false);
    }
  };

  const handleSendTest = async () => {
    setTestingPush(true);
    try {
      const res = await apiFetch<{ deliveredCount: number }>('/api/notifications/test', {
        method: 'POST',
        body: JSON.stringify({
          endpoint: currentEndpoint || undefined,
        }),
      });
      onShowToast(
        res.deliveredCount > 0
          ? `Notificação de teste enviada (${res.deliveredCount} ${res.deliveredCount === 1 ? 'aparelho' : 'aparelhos'})!`
          : 'Nenhum aparelho recebeu a notificação.'
      );
      await loadSettings();
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Erro ao enviar teste.');
    } finally {
      setTestingPush(false);
    }
  };

  const handleTriggerCheck = async () => {
    setTriggeringCheck(true);
    try {
      const res = await apiFetch<{ sentCount: number; evaluatedUsers: number; skipped?: string | null }>(
        '/api/notifications/trigger-check',
        { method: 'POST' }
      );
      if (res.skipped === 'VAPID_MISSING') {
        onShowToast('Chaves VAPID não configuradas no servidor.');
      } else {
        onShowToast(
          `Verificação concluída: ${res.sentCount} ${res.sentCount === 1 ? 'notificação enviada' : 'notificações enviadas'}.`
        );
      }
      await loadSettings();
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Falha ao disparar verificação.');
    } finally {
      setTriggeringCheck(false);
    }
  };

  const handleToggleDevice = async (dev: NotificationDevice) => {
    try {
      const res = await apiFetch<{ device: NotificationDevice }>(
        `/api/notifications/devices/${dev._id}/toggle`,
        {
          method: 'POST',
          body: JSON.stringify({ enabled: !dev.enabled }),
        }
      );
      setDevices(prev => prev.map(d => (d._id === dev._id ? { ...d, enabled: res.device.enabled } : d)));
      onShowToast(res.device.enabled ? 'Dispositivo ativado.' : 'Dispositivo silenciado.');
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Erro ao alterar dispositivo.');
    }
  };

  const handleRenameDevice = async (id: string) => {
    if (!editingLabel.trim()) return;
    try {
      const res = await apiFetch<{ device: NotificationDevice }>(`/api/notifications/devices/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ deviceLabel: editingLabel.trim() }),
      });
      setDevices(prev => prev.map(d => (d._id === id ? { ...d, deviceLabel: res.device.deviceLabel } : d)));
      setEditingDeviceId(null);
      onShowToast('Dispositivo renomeado.');
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Erro ao renomear dispositivo.');
    }
  };

  const handleDeleteDevice = async (dev: NotificationDevice) => {
    try {
      await apiFetch(`/api/notifications/devices/${dev._id}`, { method: 'DELETE' });
      setDevices(prev => prev.filter(d => d._id !== dev._id));
      onShowToast('Dispositivo removido.');
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Erro ao remover dispositivo.');
    }
  };

  const handleClearHistory = async () => {
    try {
      await apiFetch(`/api/notifications/history${isAdmin ? '?all=true' : ''}`, { method: 'DELETE' });
      setHistory([]);
      onShowToast('Histórico de notificações limpo.');
    } catch (err: unknown) {
      onShowToast(err instanceof Error ? err.message : 'Erro ao limpar histórico.');
    }
  };

  const toggleLeadDay = (day: number) => {
    updateActivePrefs(p => {
      const current = p.triggers.upcomingDue.daysBefore || [];
      const exists = current.includes(day);
      const next = exists ? current.filter(d => d !== day) : [...current, day];
      return {
        ...p,
        triggers: {
          ...p.triggers,
          upcomingDue: {
            ...p.triggers.upcomingDue,
            daysBefore: (next.length > 0 ? next : [day]).sort((a, b) => b - a),
          },
        },
      };
    });
  };

  const handleAddCustomDay = () => {
    const parsed = parseInt(customDayInput, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 60) return;
    updateActivePrefs(p => {
      const next = Array.from(new Set([...(p.triggers.upcomingDue.daysBefore || []), parsed])).sort(
        (a, b) => b - a
      );
      return {
        ...p,
        triggers: {
          ...p.triggers,
          upcomingDue: { ...p.triggers.upcomingDue, daysBefore: next },
        },
      };
    });
    setCustomDayInput('');
  };

  const toggleWeekday = (day: number) => {
    updateActivePrefs(p => {
      const current = p.schedule.allowedWeekdays || [];
      const exists = current.includes(day);
      const next = exists ? current.filter(d => d !== day) : [...current, day];
      return {
        ...p,
        schedule: {
          ...p.schedule,
          allowedWeekdays: next.sort((a, b) => a - b),
        },
      };
    });
  };

  const handleAddTimeSlot = () => {
    if (!/^\d{2}:\d{2}$/.test(newTimeInput)) return;
    updateActivePrefs(p => {
      const next = Array.from(new Set([...(p.schedule.preferredTimes || []), newTimeInput]))
        .slice(0, 3)
        .sort();
      return {
        ...p,
        schedule: { ...p.schedule, preferredTimes: next },
      };
    });
  };

  const handleRemoveTimeSlot = (slot: string) => {
    updateActivePrefs(p => {
      const next = (p.schedule.preferredTimes || []).filter(t => t !== slot);
      return {
        ...p,
        schedule: { ...p.schedule, preferredTimes: next.length > 0 ? next : ['09:00'] },
      };
    });
  };

  const togglePaymentType = (pt: PaymentType) => {
    updateActivePrefs(p => {
      const current = p.filters.paymentTypes || [];
      const exists = current.includes(pt);
      const next = exists ? current.filter(x => x !== pt) : [...current, pt];
      return {
        ...p,
        filters: {
          ...p.filters,
          paymentTypes: next.length > 0 ? next : [pt],
        },
      };
    });
  };

  const toggleMutedBill = (billId: string) => {
    updateActivePrefs(p => {
      const current = p.filters.mutedBillIds || [];
      const exists = current.includes(billId);
      const next = exists ? current.filter(id => id !== billId) : [...current, billId];
      return {
        ...p,
        filters: { ...p.filters, mutedBillIds: next },
      };
    });
  };

  const browserPermission =
    typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';

  const isTemporarilyMuted = useMemo(() => {
    if (!activePrefs?.mutedUntil) return false;
    return new Date(activePrefs.mutedUntil).getTime() > Date.now();
  }, [activePrefs?.mutedUntil]);

  if (loading && !activePrefs) {
    return (
      <div className="py-16 flex items-center justify-center text-xs font-semibold text-[var(--wallet-muted)]">
        Carregando configurações de notificação...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header & Master Controls */}
      <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 md:p-6 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-11 h-11 rounded-2xl bg-violet-500/15 text-violet-400 flex items-center justify-center shrink-0">
              {activePrefs?.enabled && !isTemporarilyMuted ? (
                <BellRing className="w-5 h-5" />
              ) : (
                <BellOff className="w-5 h-5 text-amber-400" />
              )}
            </div>
            <div>
              <h1 className="text-lg font-black tracking-tight">Central de Notificações</h1>
              <p className="text-xs text-[var(--wallet-muted)]">
                Escolha exatamente quando, como e por qual motivo você deseja receber avisos push.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canEditGlobal && (
              <div className="inline-flex rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] p-1 text-xs font-bold">
                <button
                  type="button"
                  onClick={() => {
                    setEditScope('USER');
                    setDirty(false);
                  }}
                  className={`px-3 py-1.5 rounded-xl flex items-center gap-1.5 transition cursor-pointer ${
                    editScope === 'USER'
                      ? 'bg-violet-600 text-white shadow'
                      : 'text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
                  }`}
                >
                  <UserIcon className="w-3.5 h-3.5" /> Minhas
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditScope('GLOBAL');
                    setDirty(false);
                  }}
                  className={`px-3 py-1.5 rounded-xl flex items-center gap-1.5 transition cursor-pointer ${
                    editScope === 'GLOBAL'
                      ? 'bg-violet-600 text-white shadow'
                      : 'text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
                  }`}
                >
                  <Globe className="w-3.5 h-3.5" /> Padrão Global
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={handleSave}
              disabled={saving || !dirty}
              className={`px-4 py-2.5 rounded-2xl text-xs font-extrabold flex items-center gap-1.5 transition cursor-pointer ${
                dirty
                  ? 'bg-violet-600 hover:bg-violet-500 text-white shadow-lg shadow-violet-600/25'
                  : 'bg-[var(--wallet-elevated)] text-[var(--wallet-muted)] border border-[var(--wallet-border)] cursor-not-allowed'
              }`}
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? 'Salvando...' : dirty ? 'Salvar alterações' : 'Tudo salvo'}
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-2xl bg-rose-500/15 border border-rose-500/30 text-xs text-rose-300 font-medium flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {errorMsg}
          </div>
        )}

        {!vapidConfigured && (
          <div className="p-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300 font-medium flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            As credenciais VAPID (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_MAILTO`) ainda não estão configuradas no servidor. Suas regras serão salvas, mas o envio push só funcionará após configurá-las.
          </div>
        )}

        {/* Master Toggle & Quick Snooze Bar */}
        {activePrefs && (
          <div className="pt-3 border-t border-[var(--wallet-border)] flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <ToggleSwitch
                checked={activePrefs.enabled}
                onChange={enabled => updateActivePrefs(p => ({ ...p, enabled }))}
                ariaLabel="Ativar ou pausar todas as notificações"
              />
              <div>
                <div className="text-xs font-extrabold">
                  {activePrefs.enabled
                    ? isTemporarilyMuted
                      ? `Silenciado temporariamente até ${formatDateTimeBR(activePrefs.mutedUntil)}`
                      : 'Notificações ativadas'
                    : 'Notificações pausadas'}
                </div>
                <div className="text-[11px] text-[var(--wallet-muted)]">
                  {editScope === 'GLOBAL'
                    ? 'Define o comportamento padrão para todos os moradores que não personalizaram.'
                    : 'Controle geral de todos os seus avisos push.'}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {isTemporarilyMuted ? (
                <button
                  type="button"
                  onClick={() => handleQuickMute(null)}
                  className="px-3 py-1.5 rounded-xl bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[11px] font-bold cursor-pointer"
                >
                  Retomar agora
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => handleQuickMute(24)}
                    className="px-3 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] hover:border-violet-400 text-[11px] font-bold cursor-pointer"
                  >
                    Silenciar 24h
                  </button>
                  <button
                    type="button"
                    onClick={() => handleQuickMute(24 * 7)}
                    className="px-3 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] hover:border-violet-400 text-[11px] font-bold cursor-pointer"
                  >
                    Silenciar 7 dias
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {activePrefs && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Card 1: Tipos / Motivos de Notificação */}
          <section className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl bg-violet-500/15 text-violet-400 flex items-center justify-center">
                <Sparkles className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold">Tipos e Motivos (O quê)</h2>
                <p className="text-xs text-[var(--wallet-muted)]">
                  Ative apenas os eventos que importam para você
                </p>
              </div>
            </div>

            <div className="space-y-3 divide-y divide-[var(--wallet-border)]">
              {/* Upcoming Due */}
              <div className="pt-1 space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-extrabold">Vencimento próximo</div>
                    <div className="text-[11px] text-[var(--wallet-muted)]">
                      Avisar com antecedência antes de cada conta vencer
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={activePrefs.triggers.upcomingDue.enabled}
                    onChange={enabled =>
                      updateActivePrefs(p => ({
                        ...p,
                        triggers: { ...p.triggers, upcomingDue: { ...p.triggers.upcomingDue, enabled } },
                      }))
                    }
                    ariaLabel="Ativar lembrete de vencimento próximo"
                  />
                </div>

                {activePrefs.triggers.upcomingDue.enabled && (
                  <div className="pl-1 space-y-2">
                    <div className="flex flex-wrap gap-1.5">
                      {Array.from(
                        new Set([...LEAD_DAY_PRESETS, ...activePrefs.triggers.upcomingDue.daysBefore])
                      )
                        .sort((a, b) => b - a)
                        .map(day => {
                          const selected = activePrefs.triggers.upcomingDue.daysBefore.includes(day);
                          return (
                            <button
                              key={day}
                              type="button"
                              onClick={() => toggleLeadDay(day)}
                              className={`px-2.5 py-1 rounded-xl text-[11px] font-bold border transition cursor-pointer ${
                                selected
                                  ? 'bg-violet-600 text-white border-violet-500'
                                  : 'bg-[var(--wallet-elevated)] text-[var(--wallet-muted)] border-[var(--wallet-border)] hover:border-violet-400'
                              }`}
                            >
                              {day} {day === 1 ? 'dia antes' : 'dias antes'}
                            </button>
                          );
                        })}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={1}
                        max={60}
                        placeholder="Outro nº de dias..."
                        value={customDayInput}
                        onChange={e => setCustomDayInput(e.target.value)}
                        className="w-40 px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs"
                      />
                      <button
                        type="button"
                        onClick={handleAddCustomDay}
                        className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border-strong)] text-xs font-bold flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" /> Adicionar
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Due Today */}
              <div className="pt-3 flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-extrabold">Vence hoje</div>
                  <div className="text-[11px] text-[var(--wallet-muted)]">
                    Lembrete prioritário no dia exato do vencimento
                  </div>
                </div>
                <ToggleSwitch
                  checked={activePrefs.triggers.dueToday.enabled}
                  onChange={enabled =>
                    updateActivePrefs(p => ({
                      ...p,
                      triggers: { ...p.triggers, dueToday: { enabled } },
                    }))
                  }
                  ariaLabel="Ativar lembrete no dia do vencimento"
                />
              </div>

              {/* Overdue */}
              <div className="pt-3 space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-extrabold">Conta vencida / em atraso</div>
                    <div className="text-[11px] text-[var(--wallet-muted)]">
                      Continuar avisando se a conta passar do vencimento sem baixa
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={activePrefs.triggers.overdue.enabled}
                    onChange={enabled =>
                      updateActivePrefs(p => ({
                        ...p,
                        triggers: { ...p.triggers, overdue: { ...p.triggers.overdue, enabled } },
                      }))
                    }
                    ariaLabel="Ativar lembrete de conta vencida"
                  />
                </div>
                {activePrefs.triggers.overdue.enabled && (
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <label className="flex items-center gap-1.5">
                      <span className="text-[var(--wallet-muted)]">Repetir a cada</span>
                      <select
                        value={activePrefs.triggers.overdue.repeatEveryDays}
                        onChange={e =>
                          updateActivePrefs(p => ({
                            ...p,
                            triggers: {
                              ...p.triggers,
                              overdue: { ...p.triggers.overdue, repeatEveryDays: Number(e.target.value) },
                            },
                          }))
                        }
                        className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] font-semibold"
                      >
                        <option value={1}>Todo dia</option>
                        <option value={2}>2 dias</option>
                        <option value={3}>3 dias</option>
                        <option value={7}>7 dias</option>
                      </select>
                    </label>
                    <label className="flex items-center gap-1.5">
                      <span className="text-[var(--wallet-muted)]">Máx. avisos</span>
                      <input
                        type="number"
                        min={1}
                        max={30}
                        value={activePrefs.triggers.overdue.maxRepeats}
                        onChange={e =>
                          updateActivePrefs(p => ({
                            ...p,
                            triggers: {
                              ...p.triggers,
                              overdue: {
                                ...p.triggers.overdue,
                                maxRepeats: Math.max(1, Math.min(30, Number(e.target.value) || 1)),
                              },
                            },
                          }))
                        }
                        className="w-16 px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] font-semibold tabular-nums"
                      />
                    </label>
                  </div>
                )}
              </div>

              {/* Bill Synced */}
              <div className="pt-3 flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-extrabold">Nova conta sincronizada</div>
                  <div className="text-[11px] text-[var(--wallet-muted)]">
                    Quando o importador de E-mail/API (CPFL, Corsan, etc.) atualizar faturas
                  </div>
                </div>
                <ToggleSwitch
                  checked={activePrefs.triggers.billSynced.enabled}
                  onChange={enabled =>
                    updateActivePrefs(p => ({
                      ...p,
                      triggers: { ...p.triggers, billSynced: { enabled } },
                    }))
                  }
                  ariaLabel="Ativar alerta de nova conta sincronizada"
                />
              </div>

              {/* Shared Bill Paid */}
              <div className="pt-3 flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-extrabold">Alteração em conta compartilhada</div>
                  <div className="text-[11px] text-[var(--wallet-muted)]">
                    Quando outro morador marcar como paga ou reabrir uma conta do rateio
                  </div>
                </div>
                <ToggleSwitch
                  checked={activePrefs.triggers.sharedBillPaid.enabled}
                  onChange={enabled =>
                    updateActivePrefs(p => ({
                      ...p,
                      triggers: { ...p.triggers, sharedBillPaid: { enabled } },
                    }))
                  }
                  ariaLabel="Ativar alerta de conta compartilhada paga"
                />
              </div>

              {/* Period Closed */}
              <div className="pt-3 flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-extrabold">Mês 100% quitado</div>
                  <div className="text-[11px] text-[var(--wallet-muted)]">
                    Aviso quando todas as contas do período forem pagas
                  </div>
                </div>
                <ToggleSwitch
                  checked={activePrefs.triggers.periodClosed.enabled}
                  onChange={enabled =>
                    updateActivePrefs(p => ({
                      ...p,
                      triggers: { ...p.triggers, periodClosed: { enabled } },
                    }))
                  }
                  ariaLabel="Ativar alerta de mês quitado"
                />
              </div>

              {/* Digest */}
              <div className="pt-3 space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-extrabold">Resumo periódico (Digest)</div>
                    <div className="text-[11px] text-[var(--wallet-muted)]">
                      Receba um consolidado único com total em aberto
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={activePrefs.triggers.digest.enabled}
                    onChange={enabled =>
                      updateActivePrefs(p => ({
                        ...p,
                        triggers: { ...p.triggers, digest: { ...p.triggers.digest, enabled } },
                      }))
                    }
                    ariaLabel="Ativar resumo periódico"
                  />
                </div>
                {activePrefs.triggers.digest.enabled && (
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <select
                      value={activePrefs.triggers.digest.frequency}
                      onChange={e =>
                        updateActivePrefs(p => ({
                          ...p,
                          triggers: {
                            ...p.triggers,
                            digest: {
                              ...p.triggers.digest,
                              frequency: e.target.value as 'DAILY' | 'WEEKLY',
                            },
                          },
                        }))
                      }
                      className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] font-semibold"
                    >
                      <option value="DAILY">Diário (hoje e amanhã)</option>
                      <option value="WEEKLY">Semanal (próximos 7 dias)</option>
                    </select>
                    {activePrefs.triggers.digest.frequency === 'WEEKLY' && (
                      <select
                        value={activePrefs.triggers.digest.weeklyDay}
                        onChange={e =>
                          updateActivePrefs(p => ({
                            ...p,
                            triggers: {
                              ...p.triggers,
                              digest: { ...p.triggers.digest, weeklyDay: Number(e.target.value) },
                            },
                          }))
                        }
                        className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] font-semibold"
                      >
                        {WEEKDAYS.map(w => (
                          <option key={w.value} value={w.value}>
                            {w.full}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </div>

              {/* Sync Failed (Admin only) */}
              {(isAdmin || editScope === 'GLOBAL') && (
                <div className="pt-3 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-xs font-extrabold flex items-center gap-1.5">
                      Falha na sincronização
                      <span className="px-1.5 py-0.5 rounded-md bg-rose-500/15 text-rose-400 text-[10px] font-bold">
                        Admin
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--wallet-muted)]">
                      Alertar se o conector de E-mail/API falhar durante a busca
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={activePrefs.triggers.syncFailed.enabled}
                    onChange={enabled =>
                      updateActivePrefs(p => ({
                        ...p,
                        triggers: { ...p.triggers, syncFailed: { enabled } },
                      }))
                    }
                    ariaLabel="Ativar alerta de falha na sincronização"
                  />
                </div>
              )}
            </div>
          </section>

          {/* Card 2: Quando Notificar (Agenda & Silêncio) */}
          <section className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-5">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl bg-sky-500/15 text-sky-400 flex items-center justify-center">
                <Clock className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold">Quando Notificar (Agenda)</h2>
                <p className="text-xs text-[var(--wallet-muted)]">
                  Horários preferidos, modo silencioso e dias permitidos
                </p>
              </div>
            </div>

            {/* Preferred Send Times */}
            <div className="space-y-2">
              <div className="text-xs font-extrabold">Horários preferidos de envio</div>
              <div className="text-[11px] text-[var(--wallet-muted)]">
                Lembretes agendados só serão disparados dentro da janela desses horários (até 3)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {activePrefs.schedule.preferredTimes.map(slot => (
                  <span
                    key={slot}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-violet-500/15 border border-violet-500/30 text-xs font-extrabold text-violet-300 tabular-nums"
                  >
                    <Clock className="w-3.5 h-3.5" /> {slot}
                    {activePrefs.schedule.preferredTimes.length > 1 && (
                      <button
                        type="button"
                        onClick={() => handleRemoveTimeSlot(slot)}
                        className="hover:text-rose-400 cursor-pointer"
                        aria-label={`Remover horário ${slot}`}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {activePrefs.schedule.preferredTimes.length < 3 && (
                <div className="flex items-center gap-2 pt-1">
                  <input
                    type="time"
                    value={newTimeInput}
                    onChange={e => setNewTimeInput(e.target.value)}
                    className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs font-semibold tabular-nums"
                  />
                  <button
                    type="button"
                    onClick={handleAddTimeSlot}
                    className="px-3 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border-strong)] text-xs font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" /> Adicionar horário
                  </button>
                </div>
              )}
            </div>

            {/* Quiet Hours */}
            <div className="pt-4 border-t border-[var(--wallet-border)] space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Moon className="w-4 h-4 text-indigo-400" />
                  <div>
                    <div className="text-xs font-extrabold">Horário de silêncio (Não Perturbe)</div>
                    <div className="text-[11px] text-[var(--wallet-muted)]">
                      Bloqueia qualquer push durante a madrugada ou descanso
                    </div>
                  </div>
                </div>
                <ToggleSwitch
                  checked={activePrefs.schedule.quietHours.enabled}
                  onChange={enabled =>
                    updateActivePrefs(p => ({
                      ...p,
                      schedule: {
                        ...p.schedule,
                        quietHours: { ...p.schedule.quietHours, enabled },
                      },
                    }))
                  }
                  ariaLabel="Ativar horário de silêncio"
                />
              </div>
              {activePrefs.schedule.quietHours.enabled && (
                <div className="flex flex-wrap items-center gap-3 text-xs pl-6">
                  <label className="flex items-center gap-1.5">
                    <span className="text-[var(--wallet-muted)]">Das</span>
                    <input
                      type="time"
                      value={activePrefs.schedule.quietHours.start}
                      onChange={e =>
                        updateActivePrefs(p => ({
                          ...p,
                          schedule: {
                            ...p.schedule,
                            quietHours: { ...p.schedule.quietHours, start: e.target.value },
                          },
                        }))
                      }
                      className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] font-semibold tabular-nums"
                    />
                  </label>
                  <label className="flex items-center gap-1.5">
                    <span className="text-[var(--wallet-muted)]">até</span>
                    <input
                      type="time"
                      value={activePrefs.schedule.quietHours.end}
                      onChange={e =>
                        updateActivePrefs(p => ({
                          ...p,
                          schedule: {
                            ...p.schedule,
                            quietHours: { ...p.schedule.quietHours, end: e.target.value },
                          },
                        }))
                      }
                      className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] font-semibold tabular-nums"
                    />
                  </label>
                </div>
              )}
            </div>

            {/* Allowed Weekdays */}
            <div className="pt-4 border-t border-[var(--wallet-border)] space-y-2.5">
              <div className="flex items-center gap-2">
                <Calendar className="w-4 h-4 text-emerald-400" />
                <div className="text-xs font-extrabold">Dias da semana permitidos</div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {WEEKDAYS.map(w => {
                  const selected = activePrefs.schedule.allowedWeekdays.includes(w.value);
                  return (
                    <button
                      key={w.value}
                      type="button"
                      onClick={() => toggleWeekday(w.value)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
                        selected
                          ? 'bg-emerald-600 text-white border-emerald-500'
                          : 'bg-[var(--wallet-elevated)] text-[var(--wallet-muted)] border-[var(--wallet-border)]'
                      }`}
                    >
                      {w.short}
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-[11px] text-[var(--wallet-muted)]">
                  Permitir alertas críticos (vence hoje / atrasada) em dias desmarcados
                </span>
                <ToggleSwitch
                  checked={activePrefs.schedule.allowCriticalOnMutedDays}
                  onChange={allowCriticalOnMutedDays =>
                    updateActivePrefs(p => ({
                      ...p,
                      schedule: { ...p.schedule, allowCriticalOnMutedDays },
                    }))
                  }
                  ariaLabel="Permitir alertas críticos em dias silenciados"
                />
              </div>
            </div>

            {/* Grouping Mode */}
            <div className="pt-4 border-t border-[var(--wallet-border)] space-y-2.5">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-amber-400" />
                <div className="text-xs font-extrabold">Modo de agrupamento</div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(
                  [
                    {
                      id: 'INDIVIDUAL',
                      title: 'Individual',
                      desc: '1 notificação separada para cada conta',
                    },
                    {
                      id: 'DAILY_GROUPED',
                      title: 'Agrupado por envio',
                      desc: 'Junta várias contas do dia em 1 único aviso',
                    },
                  ] as const
                ).map(opt => {
                  const selected = activePrefs.schedule.grouping === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        updateActivePrefs(p => ({
                          ...p,
                          schedule: { ...p.schedule, grouping: opt.id },
                        }))
                      }
                      className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
                        selected
                          ? 'bg-violet-500/15 border-violet-500 text-[var(--wallet-text)]'
                          : 'bg-[var(--wallet-elevated)] border-[var(--wallet-border)] text-[var(--wallet-muted)]'
                      }`}
                    >
                      <div className="text-xs font-extrabold">{opt.title}</div>
                      <div className="text-[11px] opacity-80 mt-0.5">{opt.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          {/* Card 3: Escopo e Filtros */}
          <section className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl bg-amber-500/15 text-amber-400 flex items-center justify-center">
                <Filter className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold">Escopo e Filtros (De quais contas)</h2>
                <p className="text-xs text-[var(--wallet-muted)]">
                  Refine quais contas podem disparar alertas
                </p>
              </div>
            </div>

            {/* Bill Scope */}
            <div className="space-y-2">
              <div className="text-xs font-extrabold">Escopo das contas</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(
                  [
                    {
                      id: 'MINE',
                      title: 'Apenas minhas contas',
                      desc: 'Contas individuais ou rateadas comigo',
                    },
                    {
                      id: 'ALL',
                      title: 'Todas as contas da casa',
                      desc: 'Inclui contas de todos os moradores',
                    },
                  ] as const
                ).map(opt => {
                  const selected = activePrefs.filters.billScope === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() =>
                        updateActivePrefs(p => ({
                          ...p,
                          filters: { ...p.filters, billScope: opt.id },
                        }))
                      }
                      className={`p-3 rounded-2xl border text-left transition cursor-pointer ${
                        selected
                          ? 'bg-violet-500/15 border-violet-500 text-[var(--wallet-text)]'
                          : 'bg-[var(--wallet-elevated)] border-[var(--wallet-border)] text-[var(--wallet-muted)]'
                      }`}
                    >
                      <div className="text-xs font-extrabold">{opt.title}</div>
                      <div className="text-[11px] opacity-80 mt-0.5">{opt.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Payment Types + Min Value */}
            <div className="pt-3 border-t border-[var(--wallet-border)] grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="text-xs font-extrabold">Formas de pagamento</div>
                <div className="flex flex-wrap gap-1.5">
                  {PAYMENT_OPTIONS.map(pt => {
                    const selected = activePrefs.filters.paymentTypes.includes(pt.id);
                    return (
                      <button
                        key={pt.id}
                        type="button"
                        onClick={() => togglePaymentType(pt.id)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
                          selected
                            ? 'bg-violet-600 text-white border-violet-500'
                            : 'bg-[var(--wallet-elevated)] text-[var(--wallet-muted)] border-[var(--wallet-border)]'
                        }`}
                      >
                        {pt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-extrabold">Valor mínimo (opcional)</div>
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-[var(--wallet-muted)] font-bold">R$</span>
                  <input
                    type="number"
                    min={0}
                    step="10"
                    placeholder="Sem mínimo"
                    value={activePrefs.filters.minValue ?? ''}
                    onChange={e => {
                      const raw = e.target.value;
                      updateActivePrefs(p => ({
                        ...p,
                        filters: {
                          ...p.filters,
                          minValue: raw === '' ? null : Math.max(0, Number(raw)),
                        },
                      }));
                    }}
                    className="w-full px-3 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs font-semibold tabular-nums"
                  />
                </div>
              </div>
            </div>

            {/* Silenced Specific Bills */}
            <div className="pt-3 border-t border-[var(--wallet-border)] space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-extrabold">Silenciar contas específicas</div>
                {activePrefs.filters.mutedBillIds.length > 0 && (
                  <span className="text-[11px] font-bold text-amber-400">
                    {activePrefs.filters.mutedBillIds.length} silenciada(s)
                  </span>
                )}
              </div>
              {bills.length === 0 ? (
                <div className="text-xs text-[var(--wallet-muted)]">
                  Nenhuma conta cadastrada no catálogo ainda.
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto pr-1">
                  {bills.map(bill => {
                    const muted = activePrefs.filters.mutedBillIds.includes(bill._id);
                    return (
                      <button
                        key={bill._id}
                        type="button"
                        onClick={() => toggleMutedBill(bill._id)}
                        className={`px-2.5 py-1 rounded-xl text-[11px] font-bold border flex items-center gap-1 transition cursor-pointer ${
                          muted
                            ? 'bg-rose-500/15 text-rose-300 border-rose-500/40 line-through'
                            : 'bg-[var(--wallet-elevated)] text-[var(--wallet-text)] border-[var(--wallet-border)] hover:border-violet-400'
                        }`}
                      >
                        {muted && <BellOff className="w-3 h-3" />}
                        {bill.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Card 4: Dispositivos & Ações Rápidas */}
          <section className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-emerald-500/15 text-emerald-400 flex items-center justify-center">
                  <Smartphone className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-extrabold">Dispositivos & Testes</h2>
                  <p className="text-xs text-[var(--wallet-muted)]">
                    Permissão neste navegador:{' '}
                    <span className="font-bold text-[var(--wallet-text)]">
                      {browserPermission === 'granted'
                        ? 'Permitida'
                        : browserPermission === 'denied'
                          ? 'Bloqueada'
                          : browserPermission === 'default'
                            ? 'Aguardando'
                            : 'Não suportado'}
                    </span>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={loadSettings}
                className="p-2 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] cursor-pointer"
                title="Atualizar"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Activate current device */}
            <div className="p-3.5 rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] space-y-2.5">
              <div className="text-xs font-bold">Registrar ou atualizar este aparelho</div>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={newDeviceLabel}
                  onChange={e => setNewDeviceLabel(e.target.value)}
                  placeholder="Nome amigável (ex: Celular, Notebook)"
                  className="flex-1 px-3 py-2 rounded-xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] text-xs"
                />
                <button
                  type="button"
                  onClick={handleSubscribeDevice}
                  disabled={subscribing}
                  className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-extrabold flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Bell className="w-3.5 h-3.5" />
                  {subscribing ? 'Ativando...' : 'Ativar neste aparelho'}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleSendTest}
                  disabled={testingPush || devices.length === 0}
                  className="px-3.5 py-2 rounded-xl bg-[var(--wallet-surface)] border border-[var(--wallet-border-strong)] hover:border-violet-400 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                >
                  <Send className="w-3.5 h-3.5 text-violet-400" />
                  {testingPush ? 'Enviando...' : 'Enviar notificação de teste'}
                </button>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={handleTriggerCheck}
                    disabled={triggeringCheck}
                    className="px-3.5 py-2 rounded-xl bg-[var(--wallet-surface)] border border-[var(--wallet-border-strong)] hover:border-emerald-400 text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                  >
                    <Play className="w-3.5 h-3.5 text-emerald-400" />
                    {triggeringCheck ? 'Verificando...' : 'Rodar verificação agora'}
                  </button>
                )}
              </div>
            </div>

            {/* Connected Devices List */}
            <div className="space-y-2">
              <div className="text-xs font-extrabold">
                Aparelhos conectados ({devices.length})
              </div>
              {devices.length === 0 ? (
                <div className="text-xs text-[var(--wallet-muted)] p-3 rounded-2xl border border-dashed border-[var(--wallet-border)] text-center">
                  Nenhum dispositivo cadastrado ainda. Clique em "Ativar neste aparelho" acima.
                </div>
              ) : (
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {devices.map(dev => (
                    <div
                      key={dev._id}
                      className="p-3 rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0 flex-1">
                        {editingDeviceId === dev._id ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={editingLabel}
                              onChange={e => setEditingLabel(e.target.value)}
                              className="flex-1 px-2 py-1 rounded-lg bg-[var(--wallet-surface)] border border-violet-500 text-xs"
                              autoFocus
                            />
                            <button
                              type="button"
                              onClick={() => handleRenameDevice(dev._id)}
                              className="p-1 text-emerald-400 cursor-pointer"
                            >
                              <Check className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingDeviceId(null)}
                              className="p-1 text-[var(--wallet-muted)] cursor-pointer"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-extrabold truncate">{dev.deviceLabel}</span>
                            {dev.isCurrentDevice && (
                              <span className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-400 text-[10px] font-bold">
                                Este aparelho
                              </span>
                            )}
                          </div>
                        )}
                        <div className="text-[11px] text-[var(--wallet-muted)] truncate">
                          {dev.lastUsedAt
                            ? `Último envio: ${formatDateTimeBR(dev.lastUsedAt)}`
                            : `Cadastrado em ${formatDateTimeBR(dev.createdAt)}`}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <ToggleSwitch
                          checked={dev.enabled}
                          onChange={() => handleToggleDevice(dev)}
                          ariaLabel={`Ativar ou silenciar ${dev.deviceLabel}`}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setEditingDeviceId(dev._id);
                            setEditingLabel(dev.deviceLabel);
                          }}
                          className="p-1.5 rounded-lg text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] cursor-pointer"
                          title="Renomear"
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteDevice(dev)}
                          className="p-1.5 rounded-lg text-[var(--wallet-muted)] hover:text-rose-400 cursor-pointer"
                          title="Remover"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Bottom Row: Next Scheduled Preview & Recent History */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Preview Card */}
        <section className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl bg-violet-500/15 text-violet-400 flex items-center justify-center">
                <Calendar className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold">Prévia dos Próximos Disparos</h2>
                <p className="text-xs text-[var(--wallet-muted)]">
                  {preview?.muted
                    ? 'Envios pausados no momento'
                    : preview?.nextSlot
                      ? `Próxima janela: ${formatDateTimeBR(preview.nextSlot)}`
                      : 'Nenhuma janela ativa configurada'}
                </p>
              </div>
            </div>
            {preview && (
              <span className="px-2.5 py-1 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs font-extrabold tabular-nums">
                {preview.eligibleCount} elegível(is)
              </span>
            )}
          </div>

          {!preview || preview.items.length === 0 ? (
            <div className="text-xs text-[var(--wallet-muted)] p-4 rounded-2xl border border-dashed border-[var(--wallet-border)] text-center">
              Nenhuma conta em aberto se enquadra nos seus alertas nos próximos dias.
            </div>
          ) : (
            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {preview.items.map(item => (
                <div
                  key={`${item.billId}-${item.reason}`}
                  className="p-3 rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-extrabold truncate">{item.billName}</span>
                      <span
                        className={`px-2 py-0.5 rounded-lg border text-[10px] font-bold ${reasonBadgeClass(
                          item.reason
                        )}`}
                      >
                        {item.daysUntilDue < 0
                          ? `Atrasada ${Math.abs(item.daysUntilDue)}d`
                          : item.daysUntilDue === 0
                            ? 'Vence hoje'
                            : `Em ${item.daysUntilDue}d`}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--wallet-muted)]">
                      Vencimento: {new Date(item.dueDate).toLocaleDateString('pt-BR')}
                    </div>
                  </div>
                  {item.value !== null && (
                    <div className="text-xs font-extrabold tabular-nums shrink-0">
                      R$ {formatBRL(item.value)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* History Card */}
        <section className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-2xl bg-sky-500/15 text-sky-400 flex items-center justify-center">
                <History className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold">Histórico Recente</h2>
                <p className="text-xs text-[var(--wallet-muted)]">
                  Últimas notificações enviadas pelo servidor
                </p>
              </div>
            </div>
            {history.length > 0 && (
              <button
                type="button"
                onClick={handleClearHistory}
                className="px-2.5 py-1.5 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] hover:border-rose-400 text-[11px] font-bold text-[var(--wallet-muted)] hover:text-rose-400 cursor-pointer"
              >
                Limpar
              </button>
            )}
          </div>

          {history.length === 0 ? (
            <div className="text-xs text-[var(--wallet-muted)] p-4 rounded-2xl border border-dashed border-[var(--wallet-border)] text-center">
              Nenhuma notificação enviada ainda.
            </div>
          ) : (
            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {history.map(item => (
                <div
                  key={item._id || `${item.title}-${item.notifiedAt}`}
                  className="p-3 rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`px-2 py-0.5 rounded-lg border text-[10px] font-bold ${reasonBadgeClass(
                        item.reason
                      )}`}
                    >
                      {item.reasonLabel}
                    </span>
                    <span className="text-[11px] text-[var(--wallet-muted)] tabular-nums">
                      {formatDateTimeBR(item.notifiedAt)}
                    </span>
                  </div>
                  <div className="text-xs font-extrabold">{item.title}</div>
                  {item.body && (
                    <div className="text-[11px] text-[var(--wallet-muted)]">{item.body}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
