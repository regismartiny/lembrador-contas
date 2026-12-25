import type { ActiveBillItem } from '../types';

const MONTH_SHORT = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const MONTH_FULL = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
];

export function formatBRL(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  return value.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatCurrencyFull(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return 'R$ —';
  return `R$ ${formatBRL(value)}`;
}

export function parseRefPeriod(ref: string): { month: number; year: number; key: number } | null {
  if (!ref) return null;
  const parts = ref.trim().split('/');
  if (parts.length !== 2) return null;
  const month = Number(parts[0]);
  const year = Number(parts[1]);
  if (!month || !year || month < 1 || month > 12) return null;
  return { month, year, key: year * 12 + (month - 1) };
}

export function normalizeRefPeriod(ref: string): string {
  const p = parseRefPeriod(ref);
  if (!p) return (ref || '').trim();
  return `${String(p.month).padStart(2, '0')}/${p.year}`;
}

export function getBillDisplayPeriod(
  bill: Pick<ActiveBillItem, 'dueDate' | 'referencePeriod'>
): string {
  if (bill.dueDate) {
    const d = new Date(bill.dueDate);
    if (!Number.isNaN(d.getTime())) {
      const month = String(d.getUTCMonth() + 1).padStart(2, '0');
      const year = d.getUTCFullYear();
      return `${month}/${year}`;
    }
  }
  return normalizeRefPeriod(bill.referencePeriod);
}

export function computeClosedPeriodsSet(
  activeBills: Array<Pick<ActiveBillItem, 'dueDate' | 'referencePeriod' | 'status'>>
): Set<string> {
  const stats = new Map<string, { total: number; paid: number }>();
  for (const bill of activeBills) {
    const period = getBillDisplayPeriod(bill);
    if (!period) continue;
    const cur = stats.get(period) || { total: 0, paid: 0 };
    cur.total += 1;
    if (bill.status === 'PAID') cur.paid += 1;
    stats.set(period, cur);
  }
  const closed = new Set<string>();
  for (const [period, entry] of stats.entries()) {
    if (entry.total > 0 && entry.paid === entry.total) {
      closed.add(period);
    }
  }
  return closed;
}

export function formatPeriodShort(ref: string): string {
  const p = parseRefPeriod(ref);
  if (!p) return ref;
  return `${MONTH_SHORT[p.month - 1]}/${String(p.year).slice(-2)}`;
}

export function formatPeriodLong(ref: string): string {
  const p = parseRefPeriod(ref);
  if (!p) return ref || 'Período';
  return `${MONTH_FULL[p.month - 1]} ${p.year}`;
}

export function currentRefPeriod(): string {
  const now = new Date();
  return `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
}

export function shiftRefPeriod(ref: string, deltaMonths: number): string {
  const base = parseRefPeriod(ref) || parseRefPeriod(currentRefPeriod())!;
  const nextKey = base.key + deltaMonths;
  const year = Math.floor(nextKey / 12);
  const month0 = ((nextKey % 12) + 12) % 12;
  return `${String(month0 + 1).padStart(2, '0')}/${year}`;
}

export function refPeriodToMonthInput(ref: string): string {
  const p = parseRefPeriod(ref);
  if (!p) return '';
  return `${p.year}-${String(p.month).padStart(2, '0')}`;
}

export function monthInputToRefPeriod(ym: string): string | null {
  if (!ym) return null;
  const parts = ym.split('-');
  if (parts.length !== 2) return null;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  if (!year || !month || month < 1 || month > 12) return null;
  return `${String(month).padStart(2, '0')}/${year}`;
}

export interface PeriodEntry {
  ref: string;
  key: number;
  unpaid: number;
  total: number;
  count: number;
}

export function buildChronologicalPeriods(
  activeBills: ActiveBillItem[],
  scopeUserId: string = 'ALL',
  selectedPeriod: string = 'ALL',
  curPeriod: string = currentRefPeriod()
): PeriodEntry[] {
  const map = new Map<string, PeriodEntry>();
  const cur = normalizeRefPeriod(curPeriod);

  const ensurePeriod = (ref: string) => {
    const parsed = parseRefPeriod(ref);
    if (!parsed) return null;
    const normalized = `${String(parsed.month).padStart(2, '0')}/${parsed.year}`;
    if (!map.has(normalized)) {
      map.set(normalized, {
        ref: normalized,
        key: parsed.key,
        unpaid: 0,
        total: 0,
        count: 0,
      });
    }
    return map.get(normalized)!;
  };

  for (let delta = -3; delta <= 3; delta++) {
    ensurePeriod(shiftRefPeriod(cur, delta));
  }

  if (selectedPeriod && selectedPeriod !== 'ALL') {
    for (let delta = -2; delta <= 2; delta++) {
      ensurePeriod(shiftRefPeriod(selectedPeriod, delta));
    }
  }

  for (const b of activeBills) {
    const entry = ensurePeriod(getBillDisplayPeriod(b));
    if (!entry) continue;
    if (scopeUserId !== 'ALL' && !b.users.includes(scopeUserId)) continue;
    const share =
      scopeUserId === 'ALL'
        ? b.value ?? 0
        : (b.value ?? 0) / Math.max(b.users.length, 1);
    entry.total += share;
    entry.count += 1;
    if (b.status !== 'PAID') entry.unpaid += share;
  }

  return Array.from(map.values()).sort((a, b) => a.key - b.key);
}

export function formatDueDayMonth(isoDate: string | null): string {
  if (!isoDate) return 'Sem data';
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return 'Sem data';
  const day = String(d.getUTCDate()).padStart(2, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${month}`;
}

export function formatFullDate(isoDate: string | null): string {
  if (!isoDate) return '—';
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('pt-BR', { timeZone: 'UTC' });
}

export function formatDateTime(isoDate: string | null): string {
  if (!isoDate) return '—';
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Alias kept for views that formatted timestamps with day/month + hour/minute. */
export function formatDateTimeBR(iso: string | null | undefined): string {
  return formatDateTime(iso ?? null);
}

/** Converts a base64url VAPID public key to bytes for PushManager.subscribe. */
export function urlB64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export type UrgencyKind = 'paid' | 'error' | 'overdue' | 'today' | 'soon' | 'upcoming';

export function computeBillUrgency(
  status: string,
  dueDateIso: string | null
): { kind: UrgencyKind; label: string; daysDiff: number | null } {
  if (status === 'PAID') {
    return { kind: 'paid', label: 'Pago', daysDiff: null };
  }
  if (status === 'ERROR') {
    return { kind: 'error', label: 'Revisar valor', daysDiff: null };
  }
  if (!dueDateIso) {
    return { kind: 'upcoming', label: 'A vencer', daysDiff: null };
  }

  const due = new Date(dueDateIso);
  if (Number.isNaN(due.getTime())) {
    return { kind: 'upcoming', label: 'A vencer', daysDiff: null };
  }

  const now = new Date();
  const todayMidnight = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const dueMidnight = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate());
  const diffDays = Math.round((dueMidnight - todayMidnight) / (1000 * 60 * 60 * 24));

  if (diffDays < 0) {
    const late = Math.abs(diffDays);
    return {
      kind: 'overdue',
      label: late === 1 ? 'Atrasada há 1d' : `Atrasada há ${late}d`,
      daysDiff: diffDays,
    };
  }
  if (diffDays === 0) {
    return { kind: 'today', label: 'Vence hoje', daysDiff: 0 };
  }
  if (diffDays === 1) {
    return { kind: 'soon', label: 'Vence amanhã', daysDiff: 1 };
  }
  if (diffDays <= 4) {
    return { kind: 'soon', label: `Em ${diffDays} dias`, daysDiff: diffDays };
  }
  return { kind: 'upcoming', label: `Dia ${String(due.getUTCDate()).padStart(2, '0')}`, daysDiff: diffDays };
}

export function getInitials(name: string): string {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

/* Paleta de avatares restrita à identidade: marca (violeta/fúcsia),
   sucesso (esmeralda/teal), alerta (âmbar/laranja) e perigo (rosa). */
const AVATAR_GRADIENTS = [
  'from-violet-500 to-fuchsia-500',
  'from-violet-500 to-purple-500',
  'from-emerald-500 to-teal-500',
  'from-amber-500 to-orange-500',
  'from-rose-500 to-pink-500',
  'from-teal-500 to-emerald-500',
];

export function getAvatarGradient(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_GRADIENTS[Math.abs(hash) % AVATAR_GRADIENTS.length];
}
