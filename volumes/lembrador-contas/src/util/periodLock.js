import db from '../db.js';
import { resolveBillPeriod } from './reportService.js';

/**
 * Returns the canonical MM/YYYY period key for an ActiveBill,
 * using dueDate (UTC month/year) when available and falling back to referencePeriod.
 */
export function getBillPeriodKey(bill) {
    const resolved = resolveBillPeriod(bill);
    return resolved ? resolved.referencePeriod : '';
}

/**
 * Computes the set of closed periods (MM/YYYY) from a list of ActiveBills.
 * A period is closed when it has at least one bill and every bill in that period has status === 'PAID'.
 */
export function computeClosedPeriods(activeBills) {
    const stats = new Map();
    for (const bill of activeBills || []) {
        const periodKey = getBillPeriodKey(bill);
        if (!periodKey) continue;
        let entry = stats.get(periodKey);
        if (!entry) {
            entry = { total: 0, paid: 0 };
            stats.set(periodKey, entry);
        }
        entry.total += 1;
        if (bill.status === 'PAID') {
            entry.paid += 1;
        }
    }

    const closed = new Set();
    for (const [periodKey, entry] of stats.entries()) {
        if (entry.total > 0 && entry.paid === entry.total) {
            closed.add(periodKey);
        }
    }
    return closed;
}

/**
 * Returns a chronologically sorted array of closed period strings (MM/YYYY).
 */
export function sortPeriodKeys(periods) {
    return Array.from(periods).sort((a, b) => {
        const [ma, ya] = a.split('/').map(Number);
        const [mb, yb] = b.split('/').map(Number);
        return (ya * 12 + ma) - (yb * 12 + mb);
    });
}

/**
 * Loads all active bills from the database and computes the closed periods Set.
 */
export async function getClosedPeriodsFromDb() {
    const allBills = await db.ActiveBill.find({}).lean();
    return computeClosedPeriods(allBills);
}

/**
 * Checks whether a given period key is currently closed in the database.
 */
export async function isPeriodClosedInDb(periodKey) {
    if (!periodKey) return false;
    const closedSet = await getClosedPeriodsFromDb();
    return closedSet.has(periodKey);
}

/**
 * Returns true if the incoming HTTP request carries explicit admin confirmation
 * to modify an already closed period (via JSON body, query string, or header).
 */
export function hasClosedPeriodConfirmation(req) {
    const bodyFlag = req?.body?.confirmClosedPeriod;
    if (bodyFlag === true || bodyFlag === 'true') return true;

    const queryFlag = req?.query?.confirmClosedPeriod;
    if (queryFlag === true || queryFlag === 'true') return true;

    const headerFlag = req?.headers?.['x-confirm-closed-period'];
    if (headerFlag === 'true' || headerFlag === '1') return true;

    return false;
}

/**
 * Builds the standardized 423 Locked error payload when an edit targets one or more closed periods
 * without explicit admin confirmation.
 */
export function buildClosedPeriodError(closedPeriods) {
    const list = sortPeriodKeys(new Set((closedPeriods || []).filter(Boolean)));
    const label = list.join(', ');
    const plural = list.length > 1;
    return {
        error: plural
            ? `Os períodos ${label} estão fechados (todas as contas pagas). Confirme como administrador para alterar períodos fechados.`
            : `O período ${label} está fechado (todas as contas pagas). Confirme como administrador para alterar um período fechado.`,
        code: 'PERIOD_CLOSED',
        closedPeriods: list,
        requiresConfirmation: true,
    };
}

export default {
    getBillPeriodKey,
    computeClosedPeriods,
    sortPeriodKeys,
    getClosedPeriodsFromDb,
    isPeriodClosedInDb,
    hasClosedPeriodConfirmation,
    buildClosedPeriodError,
};
