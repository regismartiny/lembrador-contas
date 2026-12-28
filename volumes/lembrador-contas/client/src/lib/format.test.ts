import { describe, expect, test } from 'bun:test';
import {
  buildChronologicalPeriods,
  computeBillUrgency,
  computeClosedPeriodsSet,
  formatBRL,
  formatCurrencyFull,
  formatPeriodLong,
  formatPeriodShort,
  getAvatarGradient,
  getBillDisplayPeriod,
  getInitials,
  monthInputToRefPeriod,
  normalizeRefPeriod,
  parseRefPeriod,
  refPeriodToMonthInput,
  shiftRefPeriod,
} from './format';
import type { ActiveBillItem } from '../types';

function makeBill(overrides: Partial<ActiveBillItem>): ActiveBillItem {
  return {
    _id: 'bill-1',
    billId: null,
    name: 'Conta',
    company: 'Empresa',
    users: ['user-1'],
    dueDate: null,
    value: 100,
    prevValue: null,
    icon: '',
    status: 'UNPAID',
    paymentType: 'PIX',
    referencePeriod: '05/2026',
    valueSourceType: 'TABLE',
    attachmentFilename: '',
    hasPdf: false,
    pdfUrl: null,
    pixCode: '',
    barcode: '',
    notes: '',
    paidAt: null,
    paidBy: '',
    ...overrides,
  };
}

describe('formatBRL / formatCurrencyFull', () => {
  test('null, undefined and NaN render as placeholders', () => {
    expect(formatBRL(null)).toBe('—');
    expect(formatBRL(undefined)).toBe('—');
    expect(formatBRL(Number.NaN)).toBe('—');
    expect(formatCurrencyFull(null)).toBe('R$ —');
  });

  test('formats with pt-BR thousand separator and two decimals', () => {
    expect(formatBRL(1234.5)).toBe('1.234,50');
    expect(formatCurrencyFull(1234.5)).toBe('R$ 1.234,50');
    expect(formatBRL(0)).toBe('0,00');
  });
});

describe('parseRefPeriod / normalizeRefPeriod', () => {
  test('parses valid periods and rejects invalid ones', () => {
    expect(parseRefPeriod('05/2026')).toEqual({ month: 5, year: 2026, key: 2026 * 12 + 4 });
    expect(parseRefPeriod('13/2026')).toBeNull();
    expect(parseRefPeriod('0/2026')).toBeNull();
    expect(parseRefPeriod('abc')).toBeNull();
    expect(parseRefPeriod('')).toBeNull();
  });

  test('normalizes single-digit months and keeps invalid input', () => {
    expect(normalizeRefPeriod('1/2026')).toBe('01/2026');
    expect(normalizeRefPeriod('12/2025')).toBe('12/2025');
    expect(normalizeRefPeriod('bogus')).toBe('bogus');
  });
});

describe('period formatting and shifting', () => {
  test('short and long forms', () => {
    expect(formatPeriodShort('05/2026')).toBe('Mai/26');
    expect(formatPeriodLong('05/2026')).toBe('Maio 2026');
    expect(formatPeriodShort('invalid')).toBe('invalid');
  });

  test('shiftRefPeriod crosses year boundaries', () => {
    expect(shiftRefPeriod('12/2025', 1)).toBe('01/2026');
    expect(shiftRefPeriod('01/2026', -1)).toBe('12/2025');
    expect(shiftRefPeriod('06/2026', 14)).toBe('08/2027');
    expect(shiftRefPeriod('06/2026', -6)).toBe('12/2025');
  });

  test('month input round-trip', () => {
    expect(refPeriodToMonthInput('05/2026')).toBe('2026-05');
    expect(monthInputToRefPeriod('2026-05')).toBe('05/2026');
    expect(monthInputToRefPeriod('2026-13')).toBeNull();
    expect(monthInputToRefPeriod('')).toBeNull();
  });
});

describe('getBillDisplayPeriod', () => {
  test('prefers dueDate (UTC) over referencePeriod', () => {
    expect(getBillDisplayPeriod(makeBill({ dueDate: '2026-05-15T12:00:00.000Z' }))).toBe('05/2026');
    expect(getBillDisplayPeriod(makeBill({ dueDate: null, referencePeriod: '3/2026' }))).toBe('03/2026');
  });
});

describe('computeClosedPeriodsSet', () => {
  test('only fully-paid periods are closed', () => {
    const bills = [
      makeBill({ _id: '1', referencePeriod: '05/2026', status: 'PAID' }),
      makeBill({ _id: '2', referencePeriod: '05/2026', status: 'PAID' }),
      makeBill({ _id: '3', referencePeriod: '06/2026', status: 'PAID' }),
      makeBill({ _id: '4', referencePeriod: '06/2026', status: 'UNPAID' }),
    ];
    expect([...computeClosedPeriodsSet(bills)].sort()).toEqual(['05/2026']);
  });
});

describe('buildChronologicalPeriods', () => {
  test('aggregates totals and unpaid shares for ALL scope', () => {
    const bills = [
      makeBill({ _id: '1', referencePeriod: '05/2026', value: 100, status: 'PAID' }),
      makeBill({ _id: '2', referencePeriod: '05/2026', value: 50, status: 'UNPAID' }),
    ];
    const periods = buildChronologicalPeriods(bills, 'ALL', 'ALL', '05/2026');
    const may = periods.find((p) => p.ref === '05/2026');
    expect(may).toBeDefined();
    expect(may?.total).toBe(150);
    expect(may?.unpaid).toBe(50);
    expect(may?.count).toBe(2);
  });

  test('divides shared bills by user count for a specific scope', () => {
    const bills = [
      makeBill({ _id: '1', referencePeriod: '05/2026', value: 200, users: ['user-1', 'user-2'], status: 'UNPAID' }),
    ];
    const periods = buildChronologicalPeriods(bills, 'user-1', 'ALL', '05/2026');
    const may = periods.find((p) => p.ref === '05/2026');
    expect(may?.total).toBe(100);
    expect(may?.unpaid).toBe(100);
  });
});

describe('computeBillUrgency', () => {
  test('PAID and ERROR take precedence over dates', () => {
    expect(computeBillUrgency('PAID', '2026-05-15T00:00:00.000Z').kind).toBe('paid');
    expect(computeBillUrgency('ERROR', '2026-05-15T00:00:00.000Z').kind).toBe('error');
    expect(computeBillUrgency('UNPAID', null).kind).toBe('upcoming');
    expect(computeBillUrgency('UNPAID', 'not-a-date').kind).toBe('upcoming');
  });

  test('today, tomorrow, overdue and upcoming buckets', () => {
    const today = new Date();
    const iso = (offsetDays: number) => {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offsetDays));
      return d.toISOString();
    };
    expect(computeBillUrgency('UNPAID', iso(0)).kind).toBe('today');
    expect(computeBillUrgency('UNPAID', iso(1)).kind).toBe('soon');
    expect(computeBillUrgency('UNPAID', iso(-1)).label).toBe('Atrasada há 1d');
    expect(computeBillUrgency('UNPAID', iso(-3)).daysDiff).toBe(-3);
    expect(computeBillUrgency('UNPAID', iso(10)).kind).toBe('upcoming');
  });
});

describe('getInitials / getAvatarGradient', () => {
  test('initials from first and last name parts', () => {
    expect(getInitials('Regis Martiny')).toBe('RM');
    expect(getInitials('Ana')).toBe('AN');
    expect(getInitials('')).toBe('?');
  });

  test('avatar gradient is deterministic per seed', () => {
    expect(getAvatarGradient('user-1')).toBe(getAvatarGradient('user-1'));
    expect(getAvatarGradient('user-1')).toMatch(/^from-/);
  });
});
