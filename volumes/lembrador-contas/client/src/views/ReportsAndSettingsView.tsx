import React, { useEffect, useState, useCallback } from 'react';
import {
  Download,
  Printer,
  Database,
  Upload,
  Bell,
  BellRing,
  CheckCircle2,
  BarChart3,
  FileText,
  Users,
  Calendar,
} from 'lucide-react';
import type { ReportMode, ReportSummaryResponse, ResidentUser } from '../types';
import { formatBRL } from '../lib/format';
import { apiFetch } from '../lib/api';

interface ReportsAndSettingsViewProps {
  users: ResidentUser[];
  isAdmin: boolean;
  vapidPublicKey: string | null | undefined;
  onRefreshBootstrap: () => Promise<void>;
  onOpenNotifications?: () => void;
}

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

export const ReportsAndSettingsView: React.FC<ReportsAndSettingsViewProps> = ({
  users,
  isAdmin,
  vapidPublicKey,
  onRefreshBootstrap,
  onOpenNotifications,
}) => {
  const [userId, setUserId] = useState('ALL');
  const [startPeriod, setStartPeriod] = useState('');
  const [endPeriod, setEndPeriod] = useState('');
  const [reportMode, setReportMode] = useState<ReportMode>('simplified');
  const [reportData, setReportData] = useState<ReportSummaryResponse | null>(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const reportRequestRef = React.useRef(0);

  // Backup state
  const [dbStats, setDbStats] = useState<{
    totalDocuments: number;
    collections: Array<{ key: string; label: string; count: number }>;
  } | null>(null);
  const [importMode, setImportMode] = useState<'merge' | 'replace'>('merge');
  const [backupMessage, setBackupMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [importing, setImporting] = useState(false);

  // Push Notification state
  const [pushStatus, setPushStatus] = useState<string>('');

  const loadReport = useCallback(async () => {
    const requestId = ++reportRequestRef.current;
    setLoadingReport(true);
    setReportError(null);
    try {
      const qs = new URLSearchParams();
      if (userId) qs.set('userId', userId);
      if (startPeriod) qs.set('startPeriod', startPeriod);
      if (endPeriod) qs.set('endPeriod', endPeriod);
      qs.set('mode', reportMode);
      const data = await apiFetch<ReportSummaryResponse>(`/api/reports?${qs.toString()}`);
      if (requestId !== reportRequestRef.current) return;
      setReportData(data);
    } catch (err: unknown) {
      if (requestId !== reportRequestRef.current) return;
      setReportError(err instanceof Error ? err.message : 'Falha ao carregar o relatório.');
    } finally {
      if (requestId === reportRequestRef.current) {
      setLoadingReport(false);
      }
    }
  }, [userId, startPeriod, endPeriod, reportMode]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  useEffect(() => {
    if (isAdmin) {
      apiFetch<{
        stats: {
          totalDocuments: number;
          collections: Array<{ key: string; label: string; count: number }>;
        };
      }>('/api/backup/stats')
        .then(res => setDbStats(res.stats))
        .catch(() => {});
    }
  }, [isAdmin]);

  const applyPreset = (preset: 'current' | '3m' | '6m' | 'year' | 'all') => {
    const now = new Date();
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

    if (preset === 'current') {
      const cur = fmt(now);
      setStartPeriod(cur);
      setEndPeriod(cur);
    } else if (preset === '3m') {
      setStartPeriod(fmt(new Date(now.getFullYear(), now.getMonth() - 2, 1)));
      setEndPeriod(fmt(now));
    } else if (preset === '6m') {
      setStartPeriod(fmt(new Date(now.getFullYear(), now.getMonth() - 5, 1)));
      setEndPeriod(fmt(now));
    } else if (preset === 'year') {
      setStartPeriod(`${now.getFullYear()}-01`);
      setEndPeriod(`${now.getFullYear()}-12`);
    } else {
      setStartPeriod('');
      setEndPeriod('');
    }
  };

  const handleSubscribePush = async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      setPushStatus('Este navegador não suporta Web Push.');
      return;
    }
    if (!vapidPublicKey) {
      setPushStatus('Chave VAPID_PUBLIC_KEY não configurada no servidor.');
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setPushStatus('Permissão de notificação negada.');
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const appKey = urlB64ToUint8Array(vapidPublicKey);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: appKey as unknown as BufferSource,
      });
      await apiFetch('/api/notifications/push/register', {
        method: 'POST',
        body: JSON.stringify({ subscription: sub }),
      });
      setPushStatus('Notificações ativadas neste dispositivo!');
    } catch (err: unknown) {
      setPushStatus(err instanceof Error ? err.message : 'Falha ao ativar notificações.');
    }
  };

  const handleSendTestPush = async () => {
    try {
      await apiFetch('/api/notifications/push/send', { method: 'POST' });
      setPushStatus('Verificação de lembretes disparada com sucesso!');
    } catch (err: unknown) {
      setPushStatus(err instanceof Error ? err.message : 'Erro ao disparar push.');
    }
  };

  const handleBackupImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    setBackupMessage(null);
    try {
      const fd = new FormData();
      fd.append('backupFile', file);
      fd.append('mode', importMode);
      const res = await apiFetch<{ message: string; stats: typeof dbStats }>('/backup/import', {
        method: 'POST',
        body: fd,
      });
      setBackupMessage({ text: res.message, ok: true });
      if (res.stats) setDbStats(res.stats);
      await onRefreshBootstrap();
      await loadReport();
    } catch (err: unknown) {
      setBackupMessage({
        text: err instanceof Error ? err.message : 'Falha ao importar backup.',
        ok: false,
      });
    } finally {
      setImporting(false);
      e.target.value = '';
    }
  };

  const report = reportData?.report;
  const isDetailed = reportMode === 'detailed';
  const isConsolidated = (report?.filters.userId || userId) === 'ALL';
  const maxMonthTotal = Math.max(
    1,
    ...(report?.months.map(m => m.totalValue) || [1])
  );

  const periodDescription = (() => {
    if (!report) return 'Todo o período disponível';
    const { startLabel, endLabel } = report.filters;
    if (startLabel && endLabel) {
      return startLabel === endLabel ? startLabel : `${startLabel} a ${endLabel}`;
    }
    if (startLabel) return `A partir de ${startLabel}`;
    if (endLabel) return `Até ${endLabel}`;
    return 'Todo o período disponível';
  })();

  return (
    <div className="space-y-6">
      {reportError && (
        <div className="rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs px-4 py-3 flex items-center justify-between gap-3">
          <span>{reportError}</span>
          <button type="button" onClick={() => loadReport()} className="px-3 py-1.5 rounded-xl bg-rose-500 text-white font-bold cursor-pointer">
            Tentar novamente
          </button>
        </div>
      )}
      {/* Header & Export Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-extrabold">Relatórios, Alertas & Backup</h2>
          <p className="text-xs text-[var(--wallet-muted)]">
            Histórico analítico de despesas, notificações push e segurança dos dados
          </p>
        </div>
        <div className="flex items-center gap-2 no-print">
          {reportData?.exportCsvUrl && (
            <a
              href={reportData.exportCsvUrl}
              className="px-3.5 py-2 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs font-bold flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" /> Exportar CSV
            </a>
          )}
          <button
            type="button"
            onClick={() => window.print()}
            className="px-3.5 py-2 rounded-2xl bg-violet-600 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" /> Imprimir / PDF
          </button>
        </div>
      </div>

      {/* Filters Panel */}
      <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-4 space-y-3 no-print">
        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div>
            <label className="block text-xs font-semibold text-[var(--wallet-muted)] mb-1">
              Escopo
            </label>
            <select
              value={userId}
              onChange={e => setUserId(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs font-semibold"
            >
              <option value="ALL">Casa Inteira (Consolidado)</option>
              {users.map(u => (
                <option key={u._id} value={u._id}>
                  Cota de {u.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--wallet-muted)] mb-1">
              Mês Inicial
            </label>
            <input
              type="month"
              value={startPeriod}
              onChange={e => setStartPeriod(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs tabular-nums"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--wallet-muted)] mb-1">
              Mês Final
            </label>
            <input
              type="month"
              value={endPeriod}
              onChange={e => setEndPeriod(e.target.value)}
              className="w-full px-3 py-2 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs tabular-nums"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-[var(--wallet-muted)] mb-1">
              Tipo de Relatório
            </label>
            <div
              role="group"
              aria-label="Tipo de relatório"
              className="grid grid-cols-2 p-1 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] gap-1"
            >
              <button
                type="button"
                aria-pressed={!isDetailed}
                onClick={() => setReportMode('simplified')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                  !isDetailed
                    ? 'bg-violet-600 text-white shadow-xs'
                    : 'text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
                }`}
              >
                <BarChart3 className="w-3.5 h-3.5" />
                Simplificado
              </button>
              <button
                type="button"
                aria-pressed={isDetailed}
                onClick={() => setReportMode('detailed')}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                  isDetailed
                    ? 'bg-violet-600 text-white shadow-xs'
                    : 'text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
                }`}
              >
                <FileText className="w-3.5 h-3.5" />
                Detalhado
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <span className="text-xs text-[var(--wallet-muted)] mr-1">Períodos rápidos:</span>
          {[
            { id: 'current', label: 'Mês atual' },
            { id: '3m', label: 'Últimos 3m' },
            { id: '6m', label: 'Últimos 6m' },
            { id: 'year', label: 'Este ano' },
            { id: 'all', label: 'Tudo' },
          ].map(p => (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p.id as 'current' | '3m' | '6m' | 'year' | 'all')}
              className="px-3 py-1 rounded-full bg-[var(--wallet-elevated)] hover:border-violet-400 border border-[var(--wallet-border)] text-xs font-semibold cursor-pointer"
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {/* KPI Summary + Monthly Visual Evolution Chart + Tables */}
      {loadingReport ? (
        <div className="p-8 text-center text-xs text-[var(--wallet-muted)]">
          Calculando relatório...
        </div>
      ) : report ? (
        <div className="space-y-4">
          {/* Report Meta Banner */}
          <div className="rounded-2xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--wallet-muted)]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                <strong className="text-[var(--wallet-text)]">Escopo:</strong> {report.filters.userName}
              </span>
              <span>
                <strong className="text-[var(--wallet-text)]">Período:</strong> {periodDescription}
              </span>
              <span>
                <strong className="text-[var(--wallet-text)]">Modo:</strong>{' '}
                <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-violet-500/15 text-violet-300 font-bold">
                  {isDetailed ? 'Detalhado' : 'Simplificado'}
                </span>
              </span>
            </div>
            {reportData?.generatedAt && (
              <span className="tabular-nums">
                Emitido em {new Date(reportData.generatedAt).toLocaleString('pt-BR')}
              </span>
            )}
          </div>

          {report.summary.totalBills === 0 ? (
            <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-8 text-center space-y-2">
              <div className="text-sm font-bold">Nenhuma fatura encontrada para este relatório</div>
              <p className="text-xs text-[var(--wallet-muted)]">
                Ajuste o escopo de usuário ou o intervalo de meses para visualizar os dados.
              </p>
            </div>
          ) : (
            <>
              {/* KPI Summary Cards */}
              <div className={`grid grid-cols-1 ${isDetailed ? 'sm:grid-cols-2 lg:grid-cols-4' : 'sm:grid-cols-3'} gap-3`}>
                <div className="p-4 rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)]">
                  <div className="text-xs text-[var(--wallet-muted)]">
                    {isConsolidated ? 'Total no Período' : 'Total da Cota'}
                  </div>
                  <div className="text-2xl font-black tabular-nums mt-1">
                    R$ {formatBRL(report.summary.totalValue)}
                  </div>
                  <div className="text-xs text-[var(--wallet-muted)] mt-0.5">
                    {report.summary.totalBills} fatura(s) em {report.summary.monthsCount} mês(es)
                  </div>
                </div>
                <div className="p-4 rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)]">
                  <div className="text-xs text-[var(--wallet-muted)]">Total Quitado</div>
                  <div className="text-2xl font-black tabular-nums text-emerald-400 mt-1">
                    R$ {formatBRL(report.summary.paidValue)}
                  </div>
                  <div className="text-xs text-[var(--wallet-muted)] mt-0.5">
                    {report.summary.paidCount} conta(s) pagas
                  </div>
                </div>
                <div className="p-4 rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)]">
                  <div className="text-xs text-[var(--wallet-muted)]">Pendente</div>
                  <div className="text-2xl font-black tabular-nums text-amber-400 mt-1">
                    R$ {formatBRL(report.summary.unpaidValue)}
                  </div>
                  <div className="text-xs text-[var(--wallet-muted)] mt-0.5">
                    {report.summary.unpaidCount} em aberto
                    {report.summary.errorCount > 0 ? ` · ${report.summary.errorCount} com erro` : ''}
                  </div>
                </div>
                {isDetailed && (
                  <div className="p-4 rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)]">
                    <div className="text-xs text-[var(--wallet-muted)] mb-1.5">
                      Formas de Pagamento
                    </div>
                    <div className="space-y-1">
                      {report.summary.byPaymentType.map(pt => (
                        <div key={pt.type} className="flex items-center justify-between text-xs">
                          <span className="text-[var(--wallet-muted)]">
                            {pt.label} ({pt.count})
                          </span>
                          <strong className="tabular-nums">R$ {formatBRL(pt.total)}</strong>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* Interactive Monthly Bar Chart */}
              {report.months.length > 0 && (
                <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-sm font-extrabold">
                      <BarChart3 className="w-4 h-4 text-violet-400" />
                      Evolução Mensal (Pago vs. Aberto)
                    </div>
                    <div className="flex items-center gap-3 text-xs text-[var(--wallet-muted)]">
                      <span className="flex items-center gap-1">
                        <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 inline-block" /> Pago
                      </span>
                      <span className="flex items-center gap-1">
                        <span className="w-2.5 h-2.5 rounded-xs bg-violet-500 inline-block" /> Aberto
                      </span>
                    </div>
                  </div>

                  <div className="flex items-end gap-3 overflow-x-auto pt-4 pb-1 min-h-44">
                    {report.months.map(m => {
                      const totalPct = Math.max(8, Math.round((m.totalValue / maxMonthTotal) * 120));
                      const paidRatio = m.totalValue > 0 ? (m.paidValue / m.totalValue) * 100 : 0;
                      return (
                        <div
                          key={m.month}
                          className="flex flex-col items-center gap-2 min-w-16 flex-1"
                        >
                          <span className="text-[10px] font-bold tabular-nums text-[var(--wallet-muted)]">
                            R$ {formatBRL(m.totalValue)}
                          </span>
                          <div
                            style={{ height: `${totalPct}px` }}
                            className="w-9 rounded-2xl bg-violet-500/35 overflow-hidden flex flex-col justify-end border border-violet-500/30"
                          >
                            <div
                              style={{ height: `${paidRatio}%` }}
                              className="w-full bg-emerald-500 transition-all"
                            />
                          </div>
                          <span className="text-xs font-bold tabular-nums">{m.formattedMonth}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* User Split Breakdown */}
              {report.userBreakdown.length > 0 && (
                <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-sm font-extrabold">
                      <Users className="w-4 h-4 text-violet-400" />
                      Resumo de Rateio por Usuário
                    </div>
                    <span className="text-xs text-[var(--wallet-muted)]">
                      {report.userBreakdown.length} participante(s)
                    </span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="border-b border-[var(--wallet-border)] text-[var(--wallet-muted)] text-left">
                          <th className="py-2 pr-3 font-semibold">Usuário</th>
                          <th className="py-2 px-2 font-semibold">Contas</th>
                          {isDetailed && (
                            <th className="py-2 px-2 font-semibold hidden md:table-cell">Por Pagamento</th>
                          )}
                          <th className="py-2 px-2 font-semibold text-right">Pago</th>
                          <th className="py-2 px-2 font-semibold text-right">Pendente</th>
                          <th className="py-2 pl-2 font-semibold text-right">Total Rateado</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--wallet-border)]">
                        {report.userBreakdown.map(row => (
                          <tr key={row.userId}>
                            <td className="py-2.5 pr-3 font-bold">{row.userName}</td>
                            <td className="py-2.5 px-2 tabular-nums">
                              {row.billCount}
                              {isDetailed && row.sharedBillCount > 0 && (
                                <span className="text-[var(--wallet-muted)] ml-1">
                                  ({row.sharedBillCount} rateada{row.sharedBillCount > 1 ? 's' : ''})
                                </span>
                              )}
                            </td>
                            {isDetailed && (
                              <td className="py-2.5 px-2 hidden md:table-cell">
                                <div className="flex flex-wrap gap-1">
                                  {row.byPaymentType.map(pt => (
                                    <span
                                      key={pt.type}
                                      className="px-2 py-0.5 rounded-full bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-[11px] tabular-nums"
                                    >
                                      {pt.label}: R$ {formatBRL(pt.total)}
                                    </span>
                                  ))}
                                </div>
                              </td>
                            )}
                            <td className="py-2.5 px-2 text-right tabular-nums text-emerald-400">
                              R$ {formatBRL(row.paidShare)}
                            </td>
                            <td className="py-2.5 px-2 text-right tabular-nums text-amber-400">
                              R$ {formatBRL(row.unpaidShare)}
                            </td>
                            <td className="py-2.5 pl-2 text-right tabular-nums font-extrabold">
                              R$ {formatBRL(row.totalShare)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Simplified Monthly Summary Table OR Detailed Per-Month Bill Breakdown */}
              {!isDetailed ? (
                report.months.length > 0 && (
                  <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-sm font-extrabold">
                        <Calendar className="w-4 h-4 text-violet-400" />
                        Resumo Mensal
                      </div>
                      <span className="text-xs text-[var(--wallet-muted)]">
                        {report.months.length} mês(es)
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="border-b border-[var(--wallet-border)] text-[var(--wallet-muted)] text-left">
                            <th className="py-2 pr-3 font-semibold">Mês</th>
                            <th className="py-2 px-2 font-semibold">Contas</th>
                            <th className="py-2 px-2 font-semibold text-right">Pago</th>
                            <th className="py-2 px-2 font-semibold text-right">Pendente</th>
                            <th className="py-2 pl-2 font-semibold text-right">Total</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--wallet-border)]">
                          {report.months.map(m => (
                            <tr key={m.month}>
                              <td className="py-2.5 pr-3 font-bold tabular-nums">{m.formattedMonth}</td>
                              <td className="py-2.5 px-2 tabular-nums">{m.billCount}</td>
                              <td className="py-2.5 px-2 text-right tabular-nums text-emerald-400">
                                R$ {formatBRL(m.paidValue)}
                              </td>
                              <td className="py-2.5 px-2 text-right tabular-nums text-amber-400">
                                R$ {formatBRL(m.unpaidValue)}
                              </td>
                              <td className="py-2.5 pl-2 text-right tabular-nums font-extrabold">
                                R$ {formatBRL(m.totalValue)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )
              ) : (
                <div className="space-y-4">
                  {report.months.map(m => (
                    <div
                      key={m.month}
                      className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm font-extrabold">
                          <Calendar className="w-4 h-4 text-violet-400" />
                          {m.formattedMonth}
                          <span className="text-xs font-medium text-[var(--wallet-muted)]">
                            ({m.billCount} conta{m.billCount > 1 ? 's' : ''})
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
                          <span className="text-[var(--wallet-muted)]">
                            Pago: <strong className="text-emerald-400">R$ {formatBRL(m.paidValue)}</strong>
                          </span>
                          <span className="text-[var(--wallet-muted)]">
                            Pendente: <strong className="text-amber-400">R$ {formatBRL(m.unpaidValue)}</strong>
                          </span>
                          <span>
                            Total: <strong>R$ {formatBRL(m.totalValue)}</strong>
                          </span>
                        </div>
                      </div>

                      {m.paymentTypeSummaries.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {m.paymentTypeSummaries.map(pt => (
                            <span
                              key={pt.type}
                              className="px-2.5 py-0.5 rounded-full bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-[11px] font-semibold tabular-nums"
                            >
                              {pt.label}: R$ {formatBRL(pt.total)}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b border-[var(--wallet-border)] text-[var(--wallet-muted)] text-left">
                              <th className="py-2 pr-3 font-semibold">Conta</th>
                              <th className="py-2 px-2 font-semibold">Venc.</th>
                              <th className="py-2 px-2 font-semibold hidden sm:table-cell">Pagamento</th>
                              <th className="py-2 px-2 font-semibold">Situação</th>
                              <th className="py-2 px-2 font-semibold hidden md:table-cell">
                                {isConsolidated ? 'Usuários' : 'Rateio'}
                              </th>
                              {!isConsolidated && (
                                <th className="py-2 px-2 font-semibold text-right hidden sm:table-cell">
                                  Valor Integral
                                </th>
                              )}
                              <th className="py-2 pl-2 font-semibold text-right">
                                {isConsolidated ? 'Valor' : 'Sua Cota'}
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--wallet-border)]">
                            {m.bills.map(bill => {
                              const statusBadgeClass =
                                bill.status === 'PAID'
                                  ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
                                  : bill.status === 'ERROR'
                                    ? 'bg-rose-500/15 text-rose-400 border-rose-500/30'
                                    : 'bg-amber-500/15 text-amber-400 border-amber-500/30';
                              return (
                                <tr key={bill._id || `${m.month}-${bill.name}`}>
                                  <td className="py-2.5 pr-3 font-semibold">{bill.name}</td>
                                  <td className="py-2.5 px-2 tabular-nums text-[var(--wallet-muted)]">
                                    {bill.formattedDueDate}
                                  </td>
                                  <td className="py-2.5 px-2 hidden sm:table-cell">
                                    {bill.paymentTypeLabel}
                                  </td>
                                  <td className="py-2.5 px-2">
                                    <span
                                      className={`inline-flex px-2 py-0.5 rounded-full border text-[11px] font-bold ${statusBadgeClass}`}
                                    >
                                      {bill.statusLabel}
                                    </span>
                                  </td>
                                  <td className="py-2.5 px-2 hidden md:table-cell text-[var(--wallet-muted)]">
                                    {isConsolidated
                                      ? bill.userNames.length > 0
                                        ? bill.userNames.join(', ')
                                        : 'Sem usuário'
                                      : bill.isShared
                                        ? `1/${bill.userCount} (${bill.userNames.join(', ')})`
                                        : 'Integral'}
                                  </td>
                                  {!isConsolidated && (
                                    <td className="py-2.5 px-2 text-right tabular-nums text-[var(--wallet-muted)] hidden sm:table-cell">
                                      {bill.fullValue !== null ? `R$ ${formatBRL(bill.fullValue)}` : '—'}
                                    </td>
                                  )}
                                  <td className="py-2.5 pl-2 text-right tabular-nums">
                                    <div className="font-extrabold">
                                      {bill.effectiveValue !== null ? `R$ ${formatBRL(bill.effectiveValue)}` : '—'}
                                    </div>
                                    {isConsolidated && bill.isShared && bill.fullValue !== null && (
                                      <div className="text-[11px] text-[var(--wallet-muted)]">
                                        R$ {formatBRL(bill.fullValue / bill.userCount)} / pessoa
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      ) : null}

      {/* Device Push Notifications & Admin Database Backup */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 no-print">
        {/* Web Push Card */}
        <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-2xl bg-violet-500/15 text-violet-400 flex items-center justify-center">
              <BellRing className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-extrabold">Alertas de Vencimento (Web Push)</h3>
              <p className="text-xs text-[var(--wallet-muted)]">
                Receba avisos no celular ou navegador antes de cada conta vencer
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleSubscribePush}
              className="px-4 py-2.5 rounded-2xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Bell className="w-3.5 h-3.5" /> Ativar neste aparelho
            </button>
            {onOpenNotifications && (
              <button
                type="button"
                onClick={onOpenNotifications}
                className="px-3.5 py-2.5 rounded-2xl bg-[var(--wallet-elevated)] border border-violet-500/40 text-violet-300 hover:bg-violet-500/15 text-xs font-bold cursor-pointer"
              >
                Configurar horários e regras
              </button>
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={handleSendTestPush}
                className="px-3.5 py-2.5 rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border-strong)] text-xs font-bold cursor-pointer"
              >
                Disparar verificação agora
              </button>
            )}
          </div>

          {pushStatus && (
            <div className="text-xs text-violet-300 font-medium flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5" /> {pushStatus}
            </div>
          )}
        </div>

        {/* Backup & Restore Card */}
        {isAdmin && (
          <div className="rounded-3xl bg-[var(--wallet-surface)] border border-[var(--wallet-border)] p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-emerald-500/15 text-emerald-400 flex items-center justify-center">
                  <Database className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-extrabold">Backup & Restauração (.zip)</h3>
                  <p className="text-xs text-[var(--wallet-muted)]">
                    {dbStats
                      ? `${dbStats.totalDocuments} documentos salvos no MongoDB`
                      : 'Exporte ou restaure todas as coleções'}
                  </p>
                </div>
              </div>
              <a
                href="/backup/download"
                className="px-3.5 py-2 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-white text-xs font-bold flex items-center gap-1.5"
              >
                <Download className="w-3.5 h-3.5" /> Baixar ZIP
              </a>
            </div>

            <div className="pt-2 border-t border-[var(--wallet-border)] flex flex-wrap items-center justify-between gap-2">
              <select
                value={importMode}
                onChange={e => setImportMode(e.target.value as 'merge' | 'replace')}
                className="px-3 py-2 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs font-semibold"
              >
                <option value="merge">Mesclar por ID (Seguro)</option>
                <option value="replace">Substituir banco inteiro</option>
              </select>

              <label className="px-3.5 py-2 rounded-xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border-strong)] hover:border-violet-400 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                {importing ? 'Restaurando...' : 'Importar ZIP'}
                <input
                  type="file"
                  accept=".zip,application/zip"
                  className="hidden"
                  onChange={handleBackupImport}
                  disabled={importing}
                />
              </label>
            </div>

            {backupMessage && (
              <div
                className={`p-2.5 rounded-xl text-xs font-medium ${
                  backupMessage.ok
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'bg-rose-500/15 text-rose-300'
                }`}
              >
                {backupMessage.text}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
