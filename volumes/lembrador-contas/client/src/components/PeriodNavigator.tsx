import React, { useMemo, useRef, useEffect } from 'react';
import { ChevronLeft, ChevronRight, Calendar } from 'lucide-react';
import type { ActiveBillItem } from '../types';
import {
  currentRefPeriod,
  formatPeriodShort,
  shiftRefPeriod,
  refPeriodToMonthInput,
  monthInputToRefPeriod,
  buildChronologicalPeriods,
} from '../lib/format';

interface PeriodNavigatorProps {
  activeBills: ActiveBillItem[];
  selectedPeriod: string;
  onSelectPeriod: (period: string) => void;
  scopeUserId?: string;
}

export const PeriodNavigator: React.FC<PeriodNavigatorProps> = ({
  activeBills,
  selectedPeriod,
  onSelectPeriod,
  scopeUserId = 'ALL',
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const cur = currentRefPeriod();

  const periods = useMemo(
    () => buildChronologicalPeriods(activeBills, scopeUserId, selectedPeriod),
    [activeBills, scopeUserId, selectedPeriod]
  );

  // Keep the selected period (or current month when viewing 'ALL') centered in the horizontal strip
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const targetRef = selectedPeriod === 'ALL' ? cur : selectedPeriod;
    const activeEl = scroller.querySelector<HTMLElement>(`[data-period="${targetRef}"]`);
    if (!activeEl) return;
    const targetLeft =
      activeEl.offsetLeft - scroller.clientWidth / 2 + activeEl.offsetWidth / 2;
    scroller.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: 'smooth',
    });
  }, [selectedPeriod, cur, periods.length]);

  const handleStepMonth = (delta: number) => {
    const base = selectedPeriod === 'ALL' ? cur : selectedPeriod;
    onSelectPeriod(shiftRefPeriod(base, delta));
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current;
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      scroller.scrollLeft += e.deltaY;
    }
  };

  const openMonthPicker = (e: React.MouseEvent<HTMLInputElement>) => {
    const input = e.currentTarget as HTMLInputElement & { showPicker?: () => void };
    if (typeof input.showPicker === 'function') {
      try {
        input.showPicker();
      } catch {
        // Native click handles fallback
      }
    }
  };

  return (
    <div className="flex items-center gap-1.5 min-w-0">
      {/* Previous Month Button */}
      <button
        type="button"
        onClick={() => handleStepMonth(-1)}
        aria-label="Período anterior"
        title="Mês anterior"
        className="w-8 h-8 rounded-full bg-[var(--wallet-surface)]/85 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] hover:border-violet-400 flex items-center justify-center shrink-0 transition cursor-pointer"
      >
        <ChevronLeft className="w-4 h-4" />
      </button>

      {/* Chronological Scrollable Pill Strip */}
      <div
        ref={scrollerRef}
        onWheel={handleWheel}
        className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar py-0.5 px-0.5"
      >
        {periods.map(p => {
          const active = selectedPeriod === p.ref;
          const isCurrent = p.ref === cur;
          const isAllPaid = p.count > 0 && p.unpaid <= 0.009;
          return (
            <button
              key={p.ref}
              type="button"
              data-period={p.ref}
              onClick={() => onSelectPeriod(p.ref)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold flex items-center gap-1.5 shrink-0 transition cursor-pointer ${
                active
                  ? 'bg-[var(--wallet-text)] text-[var(--wallet-bg)] shadow-md'
                  : isCurrent
                  ? 'bg-[var(--wallet-surface)]/95 border border-violet-500/45 text-[var(--wallet-text)]'
                  : 'bg-[var(--wallet-surface)]/80 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  isAllPaid
                    ? 'bg-emerald-400'
                    : p.count === 0
                    ? 'bg-slate-400/50'
                    : 'bg-violet-400'
                }`}
              />
              {formatPeriodShort(p.ref)}
            </button>
          );
        })}
      </div>

      {/* Next Month Button */}
      <button
        type="button"
        onClick={() => handleStepMonth(1)}
        aria-label="Próximo período"
        title="Próximo mês"
        className="w-8 h-8 rounded-full bg-[var(--wallet-surface)]/85 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] hover:border-violet-400 flex items-center justify-center shrink-0 transition cursor-pointer"
      >
        <ChevronRight className="w-4 h-4" />
      </button>

      {/* Direct Month/Year Picker for Jumping to Any Past/Future Period */}
      <div
        className="relative w-8 h-8 rounded-full bg-[var(--wallet-surface)]/85 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] hover:border-violet-400 flex items-center justify-center shrink-0 transition"
        title="Escolher mês/ano específico"
      >
        <Calendar className="w-3.5 h-3.5 pointer-events-none" />
        <input
          type="month"
          aria-label="Selecionar mês e ano"
          value={refPeriodToMonthInput(selectedPeriod === 'ALL' ? cur : selectedPeriod)}
          onClick={openMonthPicker}
          onChange={e => {
            const parsed = monthInputToRefPeriod(e.target.value);
            if (parsed) onSelectPeriod(parsed);
          }}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
        />
      </div>

      {/* Quick Return to Current Month when viewing distant/all periods */}
      {selectedPeriod !== cur && (
        <button
          type="button"
          onClick={() => onSelectPeriod(cur)}
          title={`Voltar para o mês atual (${formatPeriodShort(cur)})`}
          className="hidden sm:inline-flex px-2.5 py-1.5 rounded-full text-xs font-bold shrink-0 bg-violet-500/15 border border-violet-500/35 text-violet-300 hover:bg-violet-500/25 transition cursor-pointer"
        >
          Atual
        </button>
      )}

      {/* Pinned 'Todos' Pill — Always Visible */}
      <button
        type="button"
        onClick={() => onSelectPeriod('ALL')}
        className={`px-3 py-1.5 rounded-full text-xs font-bold shrink-0 transition cursor-pointer ${
          selectedPeriod === 'ALL'
            ? 'bg-[var(--wallet-text)] text-[var(--wallet-bg)] shadow-md'
            : 'bg-[var(--wallet-surface)]/80 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
        }`}
      >
        Todos
      </button>
    </div>
  );
};
