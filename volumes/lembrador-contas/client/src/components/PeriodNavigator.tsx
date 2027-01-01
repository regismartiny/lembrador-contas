import React, { useMemo, useRef, useLayoutEffect, useEffect, useCallback } from 'react';
import { ChevronLeft, ChevronRight, Calendar, Lock } from 'lucide-react';
import type { ActiveBillItem } from '../types';
import {
  currentRefPeriod,
  normalizeRefPeriod,
  formatPeriodShort,
  shiftRefPeriod,
  refPeriodToMonthInput,
  monthInputToRefPeriod,
  buildChronologicalPeriods,
} from '../lib/format';

interface PeriodNavigatorProps {
  activeBills: ActiveBillItem[];
  closedPeriods?: Set<string>;
  selectedPeriod: string;
  onSelectPeriod: (period: string) => void;
  scopeUserId?: string;
}

export const PeriodNavigator: React.FC<PeriodNavigatorProps> = ({
  activeBills,
  closedPeriods,
  selectedPeriod,
  onSelectPeriod,
  scopeUserId = 'ALL',
}) => {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const hasInitialCenteredRef = useRef(false);
  const lastTargetRef = useRef<string | null>(null);

  const cur = currentRefPeriod();
  const normalizedSelected =
    selectedPeriod === 'ALL' ? 'ALL' : normalizeRefPeriod(selectedPeriod);
  const targetRef = normalizedSelected === 'ALL' ? cur : normalizedSelected;

  const periods = useMemo(
    () => buildChronologicalPeriods(activeBills, scopeUserId, normalizedSelected),
    [activeBills, scopeUserId, normalizedSelected]
  );

  const centerTargetPill = useCallback(
    (behavior: ScrollBehavior) => {
      const scroller = scrollerRef.current;
      if (!scroller || scroller.clientWidth === 0) return;
      const activeEl = scroller.querySelector<HTMLElement>(`[data-period="${targetRef}"]`);
      if (!activeEl) return;

      const scrollerRect = scroller.getBoundingClientRect();
      const pillRect = activeEl.getBoundingClientRect();
      const delta =
        pillRect.left + pillRect.width / 2 - (scrollerRect.left + scrollerRect.width / 2);

      if (Math.abs(delta) < 0.5) return;

      if (behavior === 'instant') {
        scroller.scrollLeft += delta;
      } else {
        scroller.scrollTo({
          left: scroller.scrollLeft + delta,
          behavior: 'smooth',
        });
      }
    },
    [targetRef]
  );

  // Center immediately on first layout, and smoothly whenever the selected period changes
  useLayoutEffect(() => {
    const isFirstCenter = !hasInitialCenteredRef.current;
    const periodChanged = lastTargetRef.current !== targetRef;
    const behavior: ScrollBehavior = isFirstCenter || !periodChanged ? 'instant' : 'smooth';

    centerTargetPill(behavior);
    hasInitialCenteredRef.current = true;
    lastTargetRef.current = targetRef;

    const rafId = requestAnimationFrame(() => {
      if (behavior === 'instant') {
        centerTargetPill('instant');
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [centerTargetPill, targetRef, periods.length]);

  // Keep the active/current period horizontally centered across viewport resizes (desktop <-> mobile)
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || typeof ResizeObserver === 'undefined') return;

    let prevWidth = scroller.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = scroller.clientWidth;
      if (nextWidth > 0 && nextWidth !== prevWidth) {
        prevWidth = nextWidth;
        centerTargetPill('instant');
      }
    });
    observer.observe(scroller);

    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) centerTargetPill('instant');
    });

    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [centerTargetPill]);

  const handleStepMonth = (delta: number) => {
    const base = normalizedSelected === 'ALL' ? cur : normalizedSelected;
    onSelectPeriod(shiftRefPeriod(base, delta));
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey) return;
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
    <div className="space-y-2 min-w-0">
      {/* Row 1: Symmetrical Timeline Strip — Active/Current Period Locked to Horizontal Center */}
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={() => handleStepMonth(-1)}
          aria-label="Período anterior"
          title="Mês anterior"
          className="w-8 h-8 rounded-full bg-[var(--wallet-surface)]/85 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] hover:border-violet-400 flex items-center justify-center shrink-0 transition cursor-pointer"
        >
          <ChevronLeft className="w-4 h-4" />
        </button>

        <div className="relative flex-1 min-w-0 overflow-hidden [mask-image:linear-gradient(to_right,transparent,black_16px,black_calc(100%-16px),transparent)]">
          <div
            ref={scrollerRef}
            onWheel={handleWheel}
            className="w-full flex items-center gap-1.5 overflow-x-auto no-scrollbar py-1"
          >
            {/* 50% Left Spacer guarantees even the earliest/current period sits at exact horizontal center */}
            <div aria-hidden="true" className="shrink-0 basis-1/2 w-1/2 pointer-events-none" />

            {periods.map(p => {
              const active = normalizedSelected === p.ref;
              const isCurrent = p.ref === cur;
              const isClosed = Boolean(closedPeriods?.has(p.ref));
              const isAllPaid = p.count > 0 && p.unpaid <= 0.009;
              return (
                <button
                  key={p.ref}
                  type="button"
                  data-period={p.ref}
                  title={isClosed ? `${formatPeriodShort(p.ref)} — Período fechado (todas as contas pagas)` : undefined}
                  onClick={() => {
                    onSelectPeriod(p.ref);
                    if (p.ref === normalizedSelected) centerTargetPill('smooth');
                  }}
                  className={`px-3.5 py-1.5 rounded-full text-xs font-bold flex items-center gap-1.5 shrink-0 transition cursor-pointer ${
                    active
                      ? 'bg-[var(--wallet-text)] text-[var(--wallet-bg)] shadow-md'
                      : isCurrent
                      ? 'bg-[var(--wallet-surface)]/95 border border-violet-500/45 text-[var(--wallet-text)]'
                      : 'bg-[var(--wallet-surface)]/80 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
                  }`}
                >
                  {isClosed ? (
                    <Lock className="w-3 h-3 text-emerald-400 shrink-0" />
                  ) : (
                    <span
                      className={`w-2 h-2 rounded-full ${
                        isAllPaid
                          ? 'bg-emerald-400'
                          : p.count === 0
                          ? 'bg-slate-400/50'
                          : 'bg-violet-400'
                      }`}
                    />
                  )}
                  {formatPeriodShort(p.ref)}
                </button>
              );
            })}

            {/* 50% Right Spacer guarantees even the latest/current period sits at exact horizontal center */}
            <div aria-hidden="true" className="shrink-0 basis-1/2 w-1/2 pointer-events-none" />
          </div>
        </div>

        <button
          type="button"
          onClick={() => handleStepMonth(1)}
          aria-label="Próximo período"
          title="Próximo mês"
          className="w-8 h-8 rounded-full bg-[var(--wallet-surface)]/85 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] hover:border-violet-400 flex items-center justify-center shrink-0 transition cursor-pointer"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>

      {/* Row 2: Centered Quick Controls (Calendar Picker, Return to Current, All Periods) */}
      <div className="flex items-center justify-center gap-2 flex-wrap">
        <div
          className="relative px-3 py-1 rounded-full bg-[var(--wallet-surface)]/80 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)] hover:border-violet-400 text-[11px] font-bold inline-flex items-center gap-1.5 transition"
          title="Escolher mês/ano específico"
        >
          <Calendar className="w-3 h-3 pointer-events-none text-violet-400" />
          <span className="pointer-events-none">Escolher mês</span>
          <input
            type="month"
            aria-label="Selecionar mês e ano"
            value={refPeriodToMonthInput(normalizedSelected === 'ALL' ? cur : normalizedSelected)}
            onClick={openMonthPicker}
            onChange={e => {
              const parsed = monthInputToRefPeriod(e.target.value);
              if (parsed) onSelectPeriod(parsed);
            }}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
          />
        </div>

        {normalizedSelected !== cur && (
          <button
            type="button"
            onClick={() => onSelectPeriod(cur)}
            title={`Voltar para o mês atual (${formatPeriodShort(cur)})`}
            className="px-3 py-1 rounded-full text-[11px] font-bold bg-violet-500/15 border border-violet-500/35 text-violet-300 hover:bg-violet-500/25 transition cursor-pointer"
          >
            Atual ({formatPeriodShort(cur)})
          </button>
        )}

        <button
          type="button"
          onClick={() => onSelectPeriod('ALL')}
          className={`px-3 py-1 rounded-full text-[11px] font-bold transition cursor-pointer ${
            normalizedSelected === 'ALL'
              ? 'bg-[var(--wallet-text)] text-[var(--wallet-bg)] shadow-md'
              : 'bg-[var(--wallet-surface)]/80 border border-[var(--wallet-border)] text-[var(--wallet-muted)] hover:text-[var(--wallet-text)]'
          }`}
        >
          Todos
        </button>
      </div>
    </div>
  );
};
