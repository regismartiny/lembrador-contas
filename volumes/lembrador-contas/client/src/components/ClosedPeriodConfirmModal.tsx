import React from 'react';
import { Lock, ShieldAlert, X } from 'lucide-react';
import { formatPeriodLong } from '../lib/format';

interface ClosedPeriodConfirmModalProps {
  periods: string[];
  actionLabel: string;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const ClosedPeriodConfirmModal: React.FC<ClosedPeriodConfirmModalProps> = ({
  periods,
  actionLabel,
  busy = false,
  onCancel,
  onConfirm,
}) => {
  const uniquePeriods = Array.from(new Set(periods.filter(Boolean)));
  const periodLabels = uniquePeriods.map(p => `${formatPeriodLong(p)} (${p})`).join(', ');
  const plural = uniquePeriods.length > 1;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center px-4 pt-[calc(1rem+env(safe-area-inset-top))] pb-[calc(1rem+env(safe-area-inset-bottom))] bg-black/70 backdrop-blur-sm"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="closed-period-dialog-title"
        aria-describedby="closed-period-dialog-desc"
        className="animate-sheet-up w-full max-w-md rounded-3xl bg-[var(--wallet-surface)] border border-amber-500/40 p-6 shadow-2xl space-y-5"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 text-[10px] font-bold uppercase tracking-wider">
                <Lock className="w-3 h-3" />
                Acesso de Administrador
              </span>
              <h3 id="closed-period-dialog-title" className="text-base font-extrabold mt-1">
                {plural ? 'Editar períodos fechados' : 'Editar período fechado'}
              </h3>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="p-2 rounded-full bg-[var(--wallet-elevated)] hover:opacity-80 cursor-pointer"
            aria-label="Cancelar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div
          id="closed-period-dialog-desc"
          className="space-y-3 text-xs text-[var(--wallet-muted)] leading-relaxed"
        >
          <p>
            {plural ? 'Os períodos' : 'O período'}{' '}
            <strong className="text-[var(--wallet-text)]">{periodLabels}</strong>{' '}
            {plural ? 'estão marcados como fechados' : 'está marcado como fechado'} porque todas as
            contas já foram pagas e protegidas contra alterações acidentais.
          </p>

          <div className="p-3.5 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-[var(--wallet-text)]">
            <div className="text-[11px] font-bold uppercase tracking-wider text-amber-300 mb-1">
              Ação solicitada
            </div>
            <div className="font-semibold">{actionLabel}</div>
          </div>

          <p>
            Deseja confirmar esta alteração mesmo com {plural ? 'os períodos fechados' : 'o período fechado'}?
          </p>
        </div>

        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="px-4 py-2.5 rounded-2xl bg-[var(--wallet-elevated)] border border-[var(--wallet-border)] text-xs font-bold hover:opacity-90 transition cursor-pointer"
          >
            Cancelar
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className="px-5 py-2.5 rounded-2xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold shadow-lg shadow-amber-500/25 transition cursor-pointer"
          >
            {busy ? 'Confirmando...' : 'Confirmar alteração'}
          </button>
        </div>
      </div>
    </div>
  );
};
