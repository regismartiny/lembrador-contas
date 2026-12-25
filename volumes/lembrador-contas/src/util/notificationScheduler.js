import logger from './logger.js';
import WebPush from 'web-push';

// Lazy import db to avoid circular dependency with www/app
const getDb = async () => (await import('../db.js')).default;

let schedulerInterval = null;

const VALID_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const VALID_PAYMENT_TYPES = ['PIX', 'DINHEIRO'];
const VALID_GROUPINGS = ['INDIVIDUAL', 'DAILY_GROUPED'];
const VALID_BILL_SCOPES = ['MINE', 'ALL'];
const VALID_DIGEST_FREQUENCIES = ['DAILY', 'WEEKLY'];

export function getDefaultNotificationPreferences({ isAdmin = false, billScope } = {}) {
    const defaultDays = parseInt(process.env.REMINDER_DAYS || '3', 10);
    const daysBefore = Array.from(new Set([7, Number.isFinite(defaultDays) && defaultDays > 0 ? defaultDays : 3, 1]))
        .sort((a, b) => b - a);

    return {
        enabled: true,
        mutedUntil: null,
        triggers: {
            upcomingDue: {
                enabled: true,
                daysBefore,
            },
            dueToday: {
                enabled: true,
            },
            overdue: {
                enabled: true,
                repeatEveryDays: 1,
                maxRepeats: 5,
            },
            billSynced: {
                enabled: true,
            },
            sharedBillPaid: {
                enabled: true,
            },
            periodClosed: {
                enabled: true,
            },
            syncFailed: {
                enabled: Boolean(isAdmin),
            },
            digest: {
                enabled: false,
                frequency: 'WEEKLY',
                weeklyDay: 1,
            },
        },
        schedule: {
            preferredTimes: ['09:00'],
            quietHours: {
                enabled: true,
                start: '22:00',
                end: '08:00',
            },
            allowedWeekdays: [0, 1, 2, 3, 4, 5, 6],
            allowCriticalOnMutedDays: true,
            grouping: 'INDIVIDUAL',
        },
        filters: {
            billScope: billScope || (isAdmin ? 'ALL' : 'MINE'),
            paymentTypes: ['PIX', 'DINHEIRO'],
            minValue: null,
            mutedBillIds: [],
        },
    };
}

export function sanitizeNotificationPreferences(input, fallback = getDefaultNotificationPreferences()) {
    const src = input && typeof input === 'object' ? input : {};
    const base = fallback || getDefaultNotificationPreferences();

    const triggersSrc = src.triggers && typeof src.triggers === 'object' ? src.triggers : {};
    const scheduleSrc = src.schedule && typeof src.schedule === 'object' ? src.schedule : {};
    const filtersSrc = src.filters && typeof src.filters === 'object' ? src.filters : {};

    const rawDaysBefore = Array.isArray(triggersSrc.upcomingDue?.daysBefore)
        ? triggersSrc.upcomingDue.daysBefore
        : base.triggers.upcomingDue.daysBefore;
    const daysBefore = Array.from(
        new Set(
            rawDaysBefore
                .map(d => parseInt(d, 10))
                .filter(d => Number.isFinite(d) && d >= 1 && d <= 60)
        )
    ).sort((a, b) => b - a);

    const repeatEveryDaysRaw = parseInt(triggersSrc.overdue?.repeatEveryDays, 10);
    const repeatEveryDays = Number.isFinite(repeatEveryDaysRaw) && repeatEveryDaysRaw >= 1 && repeatEveryDaysRaw <= 30
        ? repeatEveryDaysRaw
        : base.triggers.overdue.repeatEveryDays;

    const maxRepeatsRaw = parseInt(triggersSrc.overdue?.maxRepeats, 10);
    const maxRepeats = Number.isFinite(maxRepeatsRaw) && maxRepeatsRaw >= 1 && maxRepeatsRaw <= 30
        ? maxRepeatsRaw
        : base.triggers.overdue.maxRepeats;

    const weeklyDayRaw = parseInt(triggersSrc.digest?.weeklyDay, 10);
    const weeklyDay = Number.isFinite(weeklyDayRaw) && weeklyDayRaw >= 0 && weeklyDayRaw <= 6
        ? weeklyDayRaw
        : base.triggers.digest.weeklyDay;

    const digestFrequency = VALID_DIGEST_FREQUENCIES.includes(triggersSrc.digest?.frequency)
        ? triggersSrc.digest.frequency
        : base.triggers.digest.frequency;

    const rawTimes = Array.isArray(scheduleSrc.preferredTimes)
        ? scheduleSrc.preferredTimes
        : base.schedule.preferredTimes;
    const preferredTimes = Array.from(
        new Set(
            rawTimes
                .map(t => String(t || '').trim())
                .filter(t => VALID_TIME_RE.test(t))
        )
    ).slice(0, 3).sort();
    if (preferredTimes.length === 0) {
        preferredTimes.push('09:00');
    }

    const quietStart = VALID_TIME_RE.test(String(scheduleSrc.quietHours?.start || ''))
        ? String(scheduleSrc.quietHours.start)
        : base.schedule.quietHours.start;
    const quietEnd = VALID_TIME_RE.test(String(scheduleSrc.quietHours?.end || ''))
        ? String(scheduleSrc.quietHours.end)
        : base.schedule.quietHours.end;

    const rawWeekdays = Array.isArray(scheduleSrc.allowedWeekdays)
        ? scheduleSrc.allowedWeekdays
        : base.schedule.allowedWeekdays;
    const allowedWeekdays = Array.from(
        new Set(
            rawWeekdays
                .map(d => parseInt(d, 10))
                .filter(d => Number.isFinite(d) && d >= 0 && d <= 6)
        )
    ).sort((a, b) => a - b);

    const grouping = VALID_GROUPINGS.includes(scheduleSrc.grouping)
        ? scheduleSrc.grouping
        : base.schedule.grouping;

    const billScope = VALID_BILL_SCOPES.includes(filtersSrc.billScope)
        ? filtersSrc.billScope
        : base.filters.billScope;

    const rawPaymentTypes = Array.isArray(filtersSrc.paymentTypes)
        ? filtersSrc.paymentTypes
        : base.filters.paymentTypes;
    const paymentTypes = Array.from(
        new Set(rawPaymentTypes.filter(pt => VALID_PAYMENT_TYPES.includes(pt)))
    );

    let minValue = base.filters.minValue;
    if (filtersSrc.minValue === null || filtersSrc.minValue === '') {
        minValue = null;
    } else if (filtersSrc.minValue !== undefined) {
        const parsed = Number(filtersSrc.minValue);
        minValue = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }

    const rawMutedIds = Array.isArray(filtersSrc.mutedBillIds)
        ? filtersSrc.mutedBillIds
        : base.filters.mutedBillIds;
    const mutedBillIds = Array.from(
        new Set(rawMutedIds.map(id => String(id || '').trim()).filter(Boolean))
    );

    let mutedUntil = base.mutedUntil || null;
    if (src.mutedUntil === null || src.mutedUntil === '') {
        mutedUntil = null;
    } else if (src.mutedUntil !== undefined) {
        const d = new Date(src.mutedUntil);
        mutedUntil = Number.isNaN(d.getTime()) ? null : d;
    }

    return {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
        mutedUntil,
        triggers: {
            upcomingDue: {
                enabled: typeof triggersSrc.upcomingDue?.enabled === 'boolean'
                    ? triggersSrc.upcomingDue.enabled
                    : base.triggers.upcomingDue.enabled,
                daysBefore: daysBefore.length > 0 ? daysBefore : [3],
            },
            dueToday: {
                enabled: typeof triggersSrc.dueToday?.enabled === 'boolean'
                    ? triggersSrc.dueToday.enabled
                    : base.triggers.dueToday.enabled,
            },
            overdue: {
                enabled: typeof triggersSrc.overdue?.enabled === 'boolean'
                    ? triggersSrc.overdue.enabled
                    : base.triggers.overdue.enabled,
                repeatEveryDays,
                maxRepeats,
            },
            billSynced: {
                enabled: typeof triggersSrc.billSynced?.enabled === 'boolean'
                    ? triggersSrc.billSynced.enabled
                    : base.triggers.billSynced.enabled,
            },
            sharedBillPaid: {
                enabled: typeof triggersSrc.sharedBillPaid?.enabled === 'boolean'
                    ? triggersSrc.sharedBillPaid.enabled
                    : base.triggers.sharedBillPaid.enabled,
            },
            periodClosed: {
                enabled: typeof triggersSrc.periodClosed?.enabled === 'boolean'
                    ? triggersSrc.periodClosed.enabled
                    : base.triggers.periodClosed.enabled,
            },
            syncFailed: {
                enabled: typeof triggersSrc.syncFailed?.enabled === 'boolean'
                    ? triggersSrc.syncFailed.enabled
                    : base.triggers.syncFailed.enabled,
            },
            digest: {
                enabled: typeof triggersSrc.digest?.enabled === 'boolean'
                    ? triggersSrc.digest.enabled
                    : base.triggers.digest.enabled,
                frequency: digestFrequency,
                weeklyDay,
            },
        },
        schedule: {
            preferredTimes,
            quietHours: {
                enabled: typeof scheduleSrc.quietHours?.enabled === 'boolean'
                    ? scheduleSrc.quietHours.enabled
                    : base.schedule.quietHours.enabled,
                start: quietStart,
                end: quietEnd,
            },
            allowedWeekdays,
            allowCriticalOnMutedDays: typeof scheduleSrc.allowCriticalOnMutedDays === 'boolean'
                ? scheduleSrc.allowCriticalOnMutedDays
                : base.schedule.allowCriticalOnMutedDays,
            grouping,
        },
        filters: {
            billScope,
            paymentTypes: paymentTypes.length > 0 ? paymentTypes : ['PIX', 'DINHEIRO'],
            minValue,
            mutedBillIds,
        },
    };
}

export function parseTimeToMinutes(timeStr) {
    if (!VALID_TIME_RE.test(String(timeStr || ''))) return null;
    const [h, m] = String(timeStr).split(':').map(Number);
    return h * 60 + m;
}

export function isWithinQuietHours(now, quietHours) {
    if (!quietHours?.enabled) return false;
    const startMin = parseTimeToMinutes(quietHours.start);
    const endMin = parseTimeToMinutes(quietHours.end);
    if (startMin === null || endMin === null || startMin === endMin) return false;

    const currentMin = now.getHours() * 60 + now.getMinutes();
    if (startMin > endMin) {
        // Overnight range (e.g. 22:00 -> 08:00)
        return currentMin >= startMin || currentMin < endMin;
    }
    return currentMin >= startMin && currentMin < endMin;
}

export function isWeekdayAllowed(now, allowedWeekdays) {
    if (!Array.isArray(allowedWeekdays) || allowedWeekdays.length === 0) return false;
    return allowedWeekdays.includes(now.getDay());
}

export function isWithinPreferredTimeWindow(now, preferredTimes, windowMinutes = 59) {
    if (!Array.isArray(preferredTimes) || preferredTimes.length === 0) return true;
    const currentMin = now.getHours() * 60 + now.getMinutes();
    return preferredTimes.some(slot => {
        const slotMin = parseTimeToMinutes(slot);
        if (slotMin === null) return false;
        return currentMin >= slotMin && currentMin <= slotMin + windowMinutes;
    });
}

export function isNotificationMuted(prefs, now = new Date()) {
    if (!prefs?.enabled) return true;
    if (prefs.mutedUntil) {
        const until = new Date(prefs.mutedUntil);
        if (!Number.isNaN(until.getTime()) && until.getTime() > now.getTime()) {
            return true;
        }
    }
    return false;
}

export function formatDateKey(date) {
    const d = new Date(date);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function formatBRLShort(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '';
    return `R$ ${value.toFixed(2).replace('.', ',')}`;
}

/**
 * Start the notification scheduler.
 * Runs checkAndNotify() on a fixed interval (default: every 15 minutes).
 */
export function startScheduler() {
    const intervalMs = parseInt(process.env.NOTIFICATION_CHECK_INTERVAL || '900000', 10);
    const reminderDays = parseInt(process.env.REMINDER_DAYS || '3', 10);

    logger.info({ intervalMs, reminderDays }, 'Notification scheduler started');

    getDb().then((db) => {
        const runCheck = async () => {
            try {
                await checkAndNotify(db, reminderDays);
                await cleanupExpiredSubscriptions(db);
            } catch (err) {
                logger.error({ err }, 'Notification scheduler run failed');
            }
        };

        const waitForConnection = () => {
            return new Promise((resolve) => {
                if (db.Mongoose?.connection?.readyState === 1) {
                    runCheck().then(resolve);
                    return;
                }
                let settled = false;
                let timer;
                const handler = async () => {
                    if (settled) return;
                    settled = true;
                    if (timer) clearTimeout(timer);
                    db.Mongoose?.connection?.off?.('open', handler);
                    await runCheck();
                    resolve();
                };
                db.Mongoose?.connection?.once?.('open', handler);
                timer = setTimeout(handler, 10000);
            });
        };

        waitForConnection().then(() => {
            schedulerInterval = setInterval(runCheck, intervalMs);
        });
    }).catch((err) => {
        logger.error({ err }, 'Notification scheduler failed to load database module');
    });
}

/**
 * Stop the notification scheduler.
 */
export function stopScheduler() {
    if (schedulerInterval) {
        clearInterval(schedulerInterval);
        schedulerInterval = null;
        logger.info('Notification scheduler stopped');
    }
}

export function getDaysUntilDue(dueDate, now = new Date()) {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const due = new Date(dueDate);
    const dueStart = new Date(due.getFullYear(), due.getMonth(), due.getDate());
    return Math.round((dueStart.getTime() - todayStart.getTime()) / (24 * 60 * 60 * 1000));
}

export function formatDueMessage(billName, daysUntilDue, value = null) {
    const valSuffix = typeof value === 'number' && Number.isFinite(value) ? ` (${formatBRLShort(value)})` : '';
    if (daysUntilDue < 0) {
        const overdue = Math.abs(daysUntilDue);
        return overdue === 1
            ? `A conta "${billName}" venceu ontem${valSuffix}.`
            : `A conta "${billName}" está atrasada há ${overdue} dias${valSuffix}.`;
    }
    if (daysUntilDue === 0) {
        return `A conta "${billName}" vence hoje${valSuffix}.`;
    }
    if (daysUntilDue === 1) {
        return `A conta "${billName}" vence amanhã${valSuffix}.`;
    }
    return `A conta "${billName}" vence em ${daysUntilDue} dias${valSuffix}.`;
}

export function billMatchesFilters(bill, prefs, userId = null) {
    if (!bill) return false;
    const filters = prefs?.filters || {};

    if (filters.billScope === 'MINE' && userId) {
        const billUsers = Array.isArray(bill.users) ? bill.users.map(u => String(u)) : [];
        if (!billUsers.includes(String(userId))) {
            return false;
        }
    }

    if (Array.isArray(filters.paymentTypes) && filters.paymentTypes.length > 0 && bill.paymentType) {
        if (!filters.paymentTypes.includes(bill.paymentType)) {
            return false;
        }
    }

    if (typeof filters.minValue === 'number' && filters.minValue > 0) {
        if (typeof bill.value === 'number' && Number.isFinite(bill.value) && bill.value < filters.minValue) {
            return false;
        }
    }

    if (Array.isArray(filters.mutedBillIds) && filters.mutedBillIds.length > 0) {
        const muted = new Set(filters.mutedBillIds.map(String));
        if (
            (bill.billId && muted.has(String(bill.billId))) ||
            (bill._id && muted.has(String(bill._id))) ||
            (bill.name && muted.has(String(bill.name)))
        ) {
            return false;
        }
    }

    return true;
}

export function evaluateBillRemindersForPrefs({
    bills = [],
    prefs,
    now = new Date(),
    existingDedupeKeys = new Set(),
    userId = null,
    force = false,
}) {
    if (isNotificationMuted(prefs, now) && !force) {
        return { notifications: [], skippedReason: 'MUTED' };
    }

    if (!force && isWithinQuietHours(now, prefs.schedule?.quietHours)) {
        return { notifications: [], skippedReason: 'QUIET_HOURS' };
    }

    if (!force && !isWithinPreferredTimeWindow(now, prefs.schedule?.preferredTimes)) {
        return { notifications: [], skippedReason: 'OUTSIDE_PREFERRED_TIME' };
    }

    const weekdayOk = force || isWeekdayAllowed(now, prefs.schedule?.allowedWeekdays);
    const allowCriticalOnMutedDays = Boolean(prefs.schedule?.allowCriticalOnMutedDays);
    const todayKey = formatDateKey(now);
    const scopeTag = userId ? `u:${userId}` : 'global';

    const eligibleBills = bills.filter(bill =>
        bill &&
        bill.status === 'UNPAID' &&
        bill.dueDate &&
        billMatchesFilters(bill, prefs, userId)
    );

    const notifications = [];

    for (const bill of eligibleBills) {
        const billIdStr = bill._id ? String(bill._id) : bill.name;
        const daysUntilDue = getDaysUntilDue(bill.dueDate, now);

        // 1. Overdue
        if (daysUntilDue < 0 && prefs.triggers?.overdue?.enabled) {
            if (!weekdayOk && !allowCriticalOnMutedDays) continue;
            const daysOverdue = Math.abs(daysUntilDue);
            const repeatEvery = Math.max(1, prefs.triggers.overdue.repeatEveryDays || 1);
            const maxRepeats = Math.max(1, prefs.triggers.overdue.maxRepeats || 5);
            const occurrenceIndex = Math.floor((daysOverdue - 1) / repeatEvery) + 1;
            const isRepeatDay = (daysOverdue - 1) % repeatEvery === 0;
            if (isRepeatDay && occurrenceIndex <= maxRepeats) {
                const dedupeKey = `overdue:${billIdStr}:${todayKey}:${scopeTag}`;
                if (!existingDedupeKeys.has(dedupeKey)) {
                    notifications.push({
                        reason: 'OVERDUE',
                        title: 'Lembrador de Contas: Conta vencida!',
                        body: formatDueMessage(bill.name, daysUntilDue, bill.value),
                        bill,
                        daysBeforeDue: daysUntilDue,
                        dedupeKey,
                        url: '/carteira',
                    });
                }
            }
            continue;
        }

        // 2. Due today
        if (daysUntilDue === 0 && prefs.triggers?.dueToday?.enabled) {
            if (!weekdayOk && !allowCriticalOnMutedDays) continue;
            const dedupeKey = `due_today:${billIdStr}:${todayKey}:${scopeTag}`;
            if (!existingDedupeKeys.has(dedupeKey)) {
                notifications.push({
                    reason: 'DUE_TODAY',
                    title: 'Lembrador de Contas: Vence hoje!',
                    body: formatDueMessage(bill.name, 0, bill.value),
                    bill,
                    daysBeforeDue: 0,
                    dedupeKey,
                    url: '/carteira',
                });
            }
            continue;
        }

        // 3. Upcoming due (multi-milestone)
        if (daysUntilDue > 0 && prefs.triggers?.upcomingDue?.enabled) {
            if (!weekdayOk) continue;
            const milestones = Array.isArray(prefs.triggers.upcomingDue.daysBefore)
                ? prefs.triggers.upcomingDue.daysBefore
                : [3];
            if (milestones.includes(daysUntilDue)) {
                const dedupeKey = `upcoming:${billIdStr}:d${daysUntilDue}:${scopeTag}`;
                if (!existingDedupeKeys.has(dedupeKey)) {
                    notifications.push({
                        reason: 'UPCOMING_DUE',
                        title: 'Lembrador de Contas: Conta próxima do vencimento!',
                        body: formatDueMessage(bill.name, daysUntilDue, bill.value),
                        bill,
                        daysBeforeDue: daysUntilDue,
                        dedupeKey,
                        url: '/carteira',
                    });
                }
            }
        }
    }

    // 4. Periodic Digest
    if (weekdayOk && prefs.triggers?.digest?.enabled) {
        const freq = prefs.triggers.digest.frequency || 'WEEKLY';
        const shouldSendDigest =
            force ||
            freq === 'DAILY' ||
            (freq === 'WEEKLY' && now.getDay() === (prefs.triggers.digest.weeklyDay ?? 1));

        if (shouldSendDigest) {
            const windowDays = freq === 'DAILY' ? 1 : 7;
            const digestBills = eligibleBills.filter(b => {
                const d = getDaysUntilDue(b.dueDate, now);
                return d <= windowDays;
            });
            if (digestBills.length > 0) {
                const dedupeKey = `digest:${freq}:${todayKey}:${scopeTag}`;
                if (!existingDedupeKeys.has(dedupeKey)) {
                    const total = digestBills.reduce((acc, b) => acc + (typeof b.value === 'number' ? b.value : 0), 0);
                    const periodText = freq === 'DAILY' ? 'hoje e amanhã' : 'nos próximos 7 dias';
                    const totalText = total > 0 ? ` — total ${formatBRLShort(total)}` : '';
                    notifications.push({
                        reason: 'DIGEST',
                        title: freq === 'DAILY'
                            ? 'Resumo Diário de Contas'
                            : 'Resumo Semanal de Contas',
                        body: `Você tem ${digestBills.length} ${digestBills.length === 1 ? 'conta em aberto' : 'contas em aberto'} ${periodText}${totalText}.`,
                        bill: null,
                        daysBeforeDue: null,
                        dedupeKey,
                        url: '/carteira',
                    });
                }
            }
        }
    }

    return { notifications, skippedReason: null };
}

export function computeNextScheduledPreview({ bills = [], prefs, now = new Date(), userId = null }) {
    const muted = isNotificationMuted(prefs, now);
    const eligibleBills = bills.filter(bill =>
        bill &&
        bill.status === 'UNPAID' &&
        bill.dueDate &&
        billMatchesFilters(bill, prefs, userId)
    );

    const preferredTimes = Array.isArray(prefs?.schedule?.preferredTimes) && prefs.schedule.preferredTimes.length > 0
        ? [...prefs.schedule.preferredTimes].sort()
        : ['09:00'];
    const allowedWeekdays = Array.isArray(prefs?.schedule?.allowedWeekdays)
        ? prefs.schedule.allowedWeekdays
        : [0, 1, 2, 3, 4, 5, 6];

    // Find next scheduled date/time within the next 14 days
    let nextSlot = null;
    if (!muted && allowedWeekdays.length > 0) {
        const startFrom = prefs?.mutedUntil && new Date(prefs.mutedUntil) > now
            ? new Date(prefs.mutedUntil)
            : now;

        for (let dayOffset = 0; dayOffset < 14 && !nextSlot; dayOffset++) {
            const candidateDay = new Date(startFrom.getFullYear(), startFrom.getMonth(), startFrom.getDate() + dayOffset);
            if (!allowedWeekdays.includes(candidateDay.getDay())) continue;
            for (const slot of preferredTimes) {
                const mins = parseTimeToMinutes(slot);
                if (mins === null) continue;
                const candidate = new Date(
                    candidateDay.getFullYear(),
                    candidateDay.getMonth(),
                    candidateDay.getDate(),
                    Math.floor(mins / 60),
                    mins % 60,
                    0,
                    0
                );
                if (candidate.getTime() > startFrom.getTime() && !isWithinQuietHours(candidate, prefs.schedule?.quietHours)) {
                    nextSlot = candidate.toISOString();
                    break;
                }
            }
        }
    }

    // Collect upcoming items in the next 7 days
    const upcomingItems = [];
    const milestones = Array.isArray(prefs?.triggers?.upcomingDue?.daysBefore)
        ? prefs.triggers.upcomingDue.daysBefore
        : [3];
    const maxLead = Math.max(7, ...milestones, 0);

    for (const bill of eligibleBills) {
        const daysUntilDue = getDaysUntilDue(bill.dueDate, now);
        if (daysUntilDue < 0 && prefs?.triggers?.overdue?.enabled) {
            upcomingItems.push({
                billId: String(bill._id || ''),
                billName: bill.name,
                dueDate: bill.dueDate,
                daysUntilDue,
                value: typeof bill.value === 'number' ? bill.value : null,
                reason: 'OVERDUE',
            });
        } else if (daysUntilDue === 0 && prefs?.triggers?.dueToday?.enabled) {
            upcomingItems.push({
                billId: String(bill._id || ''),
                billName: bill.name,
                dueDate: bill.dueDate,
                daysUntilDue,
                value: typeof bill.value === 'number' ? bill.value : null,
                reason: 'DUE_TODAY',
            });
        } else if (daysUntilDue > 0 && daysUntilDue <= maxLead && prefs?.triggers?.upcomingDue?.enabled) {
            upcomingItems.push({
                billId: String(bill._id || ''),
                billName: bill.name,
                dueDate: bill.dueDate,
                daysUntilDue,
                value: typeof bill.value === 'number' ? bill.value : null,
                reason: 'UPCOMING_DUE',
            });
        }
    }

    upcomingItems.sort((a, b) => a.daysUntilDue - b.daysUntilDue);

    return {
        muted,
        mutedUntil: prefs?.mutedUntil ? new Date(prefs.mutedUntil).toISOString() : null,
        nextSlot,
        eligibleCount: upcomingItems.length,
        items: upcomingItems.slice(0, 8),
    };
}

export async function resolveEffectivePreferences(db, { userId = null, isAdmin = false } = {}) {
    const baseDefaults = getDefaultNotificationPreferences({ isAdmin });
    if (!db?.NotificationPreference || typeof db.NotificationPreference.findOne !== 'function') {
        return baseDefaults;
    }

    const globalDoc = await db.NotificationPreference.findOne({ scopeKey: 'GLOBAL' }).lean();
    const globalPrefs = globalDoc
        ? sanitizeNotificationPreferences(globalDoc, baseDefaults)
        : baseDefaults;

    if (!userId) {
        return globalPrefs;
    }

    const userDoc = await db.NotificationPreference.findOne({ scopeKey: `user:${userId}` }).lean();
    if (!userDoc) {
        return {
            ...globalPrefs,
            filters: {
                ...globalPrefs.filters,
                billScope: isAdmin ? globalPrefs.filters.billScope : 'MINE',
            },
        };
    }

    return sanitizeNotificationPreferences(userDoc, globalPrefs);
}

/**
 * Legacy fallback checkAndNotify when NotificationPreference model is absent (e.g., isolated unit tests).
 */
async function runLegacyCheckAndNotify(db, reminderDays, now) {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dueDateLimit = new Date(now);
    dueDateLimit.setDate(now.getDate() + reminderDays);
    dueDateLimit.setHours(23, 59, 59, 999);

    const unpaidBills = await db.ActiveBill.find({
        status: 'UNPAID',
        dueDate: { $gte: todayStart, $lte: dueDateLimit }
    }).lean();

    if (!unpaidBills.length) {
        logger.debug('No unpaid bills within reminder window');
        return { sentCount: 0, evaluatedUsers: 0 };
    }

    logger.info({ unpaidBillCount: unpaidBills.length }, 'Found bills within notification window');

    const unpaidBillIds = unpaidBills.map(b => b._id).filter(Boolean);
    const existingReminders = await db.BillReminder.find({
        activeBill: { $in: unpaidBillIds },
        notifiedAt: { $ne: null }
    }).lean();
    const notifiedBillIds = new Set(
        existingReminders
            .filter(r => r.notifiedAt !== null && r.activeBill != null)
            .map(r => r.activeBill.toString())
    );

    const billsToNotify = unpaidBills.filter(bill => {
        const billIdStr = bill._id ? bill._id.toString() : null;
        if (billIdStr && notifiedBillIds.has(billIdStr)) {
            logger.debug({ billId: billIdStr }, 'Bill reminder already exists');
            return false;
        }
        return true;
    });

    if (!billsToNotify.length) {
        return { sentCount: 0, evaluatedUsers: 0 };
    }

    let activeSubscriptions = await db.PushNotificationSubscription.find({}).lean();
    if (!activeSubscriptions.length) {
        logger.debug('No active push subscriptions');
        return { sentCount: 0, evaluatedUsers: 0 };
    }

    let sentCount = 0;
    for (const bill of billsToNotify) {
        const billIdStr = bill._id ? bill._id.toString() : null;
        const daysUntilDue = getDaysUntilDue(bill.dueDate, now);
        const title = 'Lembrador de Contas: Conta próxima do vencimento!';
        const body = formatDueMessage(bill.name, daysUntilDue);

        const { deliveredCount, expiredSubs } = await sendPushToSubscriptions(db, activeSubscriptions, { title, body });
        if (expiredSubs.size > 0) {
            activeSubscriptions = activeSubscriptions.filter(s => !expiredSubs.has(s));
        }

        if (deliveredCount > 0 && billIdStr) {
            const reminder = new db.BillReminder({
                title,
                body,
                status: 'CREATED',
                reason: daysUntilDue <= 0 ? 'DUE_TODAY' : 'UPCOMING_DUE',
                deliveryStatus: 'DELIVERED',
                deliveredCount,
                dueDate: bill.dueDate,
                daysBeforeDue: daysUntilDue,
                activeBill: bill._id,
                notifiedAt: new Date()
            });
            await reminder.save();
            sentCount++;
            logger.info({ billId: billIdStr, deliveredCount }, 'Created bill reminder');
        }
    }

    return { sentCount, evaluatedUsers: 1 };
}

/**
 * Check for unpaid bills (upcoming, due today, overdue, digest) and send push notifications
 * respecting each user's NotificationPreference.
 */
export async function checkAndNotify(db, reminderDays = 3, options = {}) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidMailto = process.env.VAPID_MAILTO;

    if (!vapidPublicKey || !vapidPrivateKey || !vapidMailto) {
        logger.warn('VAPID credentials are missing; skipping notification check');
        return { sentCount: 0, evaluatedUsers: 0, skipped: 'VAPID_MISSING' };
    }

    const now = options.now ? new Date(options.now) : new Date();
    const force = Boolean(options.force);

    try {
        // Backward compatibility for tests mocking a minimal db without NotificationPreference
        if (!db.NotificationPreference) {
            return await runLegacyCheckAndNotify(db, reminderDays, now);
        }

        const allSubscriptions = await db.PushNotificationSubscription.find({}).lean();
        const enabledSubscriptions = (allSubscriptions || []).filter(s => s && s.enabled !== false);
        if (!enabledSubscriptions.length) {
            logger.debug('No enabled push subscriptions');
            return { sentCount: 0, evaluatedUsers: 0 };
        }

        const [unpaidBills, allUsers, allPrefs, recentReminders] = await Promise.all([
            db.ActiveBill.find({ status: 'UNPAID' }).lean(),
            db.User ? db.User.find({}).lean() : Promise.resolve([]),
            db.NotificationPreference.find({}).lean(),
            // Only recent reminders are needed for dedupe; loading the whole
            // history every cycle grows unbounded. Window is configurable.
            db.BillReminder.find({
                notifiedAt: {
                    $gte: new Date(now.getTime() - (parseInt(process.env.NOTIFICATION_DEDUPE_WINDOW_DAYS || '14', 10) * 24 * 60 * 60 * 1000)),
                },
            }).lean(),
        ]);

        const userMap = new Map((allUsers || []).map(u => [String(u._id), u]));
        const prefMap = new Map((allPrefs || []).map(p => [p.scopeKey, p]));
        const globalBase = prefMap.has('GLOBAL')
            ? sanitizeNotificationPreferences(prefMap.get('GLOBAL'), getDefaultNotificationPreferences({ isAdmin: true }))
            : getDefaultNotificationPreferences({ isAdmin: true });

        const existingDedupeKeys = new Set(
            (recentReminders || [])
                .map(r => r.dedupeKey)
                .filter(Boolean)
        );

        // Group subscriptions by owner (userId string or '__GLOBAL__' for anonymous devices)
        const subsByOwner = new Map();
        for (const sub of enabledSubscriptions) {
            const ownerKey = sub.userId ? String(sub.userId) : '__GLOBAL__';
            if (!subsByOwner.has(ownerKey)) subsByOwner.set(ownerKey, []);
            subsByOwner.get(ownerKey).push(sub);
        }

        let totalSent = 0;
        let evaluatedUsers = 0;

        for (const [ownerKey, ownerSubs] of subsByOwner.entries()) {
            evaluatedUsers++;
            const userId = ownerKey === '__GLOBAL__' ? null : ownerKey;
            const userObj = userId ? userMap.get(userId) : null;
            const isAdmin = userId ? Boolean(userObj?.admin) : true;

            const userPrefDoc = userId ? prefMap.get(`user:${userId}`) : null;
            const prefs = userPrefDoc
                ? sanitizeNotificationPreferences(userPrefDoc, globalBase)
                : {
                    ...globalBase,
                    filters: {
                        ...globalBase.filters,
                        billScope: userId && !isAdmin ? 'MINE' : globalBase.filters.billScope,
                    },
                };

            const { notifications } = evaluateBillRemindersForPrefs({
                bills: unpaidBills || [],
                prefs,
                now,
                existingDedupeKeys,
                userId,
                force,
            });

            if (!notifications.length) continue;

            let activeSubs = [...ownerSubs];

            // Grouping: combine multiple bill alerts into one grouped push if requested
            const billAlerts = notifications.filter(n => n.reason !== 'DIGEST');
            const digestAlerts = notifications.filter(n => n.reason === 'DIGEST');

            const dispatchQueue = [];
            if (prefs.schedule?.grouping === 'DAILY_GROUPED' && billAlerts.length > 1) {
                const names = billAlerts.slice(0, 3).map(n => n.bill?.name).filter(Boolean).join(', ');
                const extra = billAlerts.length > 3 ? ` e +${billAlerts.length - 3}` : '';
                dispatchQueue.push({
                    title: `Lembrador de Contas: ${billAlerts.length} contas precisam de atenção`,
                    body: `${names}${extra}. Toque para ver sua carteira.`,
                    reason: billAlerts.some(n => n.reason === 'OVERDUE')
                        ? 'OVERDUE'
                        : billAlerts.some(n => n.reason === 'DUE_TODAY')
                            ? 'DUE_TODAY'
                            : 'UPCOMING_DUE',
                    url: '/carteira',
                    records: billAlerts,
                });
            } else {
                for (const item of billAlerts) {
                    dispatchQueue.push({
                        title: item.title,
                        body: item.body,
                        reason: item.reason,
                        url: item.url,
                        records: [item],
                    });
                }
            }

            for (const digest of digestAlerts) {
                dispatchQueue.push({
                    title: digest.title,
                    body: digest.body,
                    reason: 'DIGEST',
                    url: digest.url,
                    records: [digest],
                });
            }

            for (const batch of dispatchQueue) {
                const { deliveredCount, expiredSubs } = await sendPushToSubscriptions(db, activeSubs, {
                    title: batch.title,
                    body: batch.body,
                    url: batch.url,
                    tag: batch.reason,
                });
                if (expiredSubs.size > 0) {
                    activeSubs = activeSubs.filter(s => !expiredSubs.has(s));
                }

                if (deliveredCount > 0) {
                    totalSent++;
                    for (const rec of batch.records) {
                        existingDedupeKeys.add(rec.dedupeKey);
                        const reminder = new db.BillReminder({
                            title: batch.title,
                            body: rec.body || batch.body,
                            status: 'CREATED',
                            reason: rec.reason,
                            deliveryStatus: 'DELIVERED',
                            deliveredCount,
                            dedupeKey: rec.dedupeKey,
                            userId: userId || null,
                            dueDate: rec.bill?.dueDate || null,
                            daysBeforeDue: rec.daysBeforeDue ?? null,
                            activeBill: rec.bill?._id || null,
                            notifiedAt: now,
                        });
                        await reminder.save();
                    }
                }
            }
        }

        return { sentCount: totalSent, evaluatedUsers };
    } catch (err) {
        logger.error({ err }, 'Notification check failed');
        return { sentCount: 0, evaluatedUsers: 0, error: err.message };
    }
}

/**
 * Dispatch real-time domain event notifications (bill synced, shared bill paid, period closed, sync failed).
 */
export async function dispatchEventNotification(db, event) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidMailto = process.env.VAPID_MAILTO;

    if (!vapidPublicKey || !vapidPrivateKey || !vapidMailto) {
        return { sentCount: 0, skipped: 'VAPID_MISSING' };
    }

    const { type, title, body, bill = null, actorUserId = null, url = '/carteira', now = new Date() } = event || {};
    if (!type || !title) return { sentCount: 0 };

    const triggerKeyMap = {
        BILL_SYNCED: 'billSynced',
        SHARED_BILL_PAID: 'sharedBillPaid',
        PERIOD_CLOSED: 'periodClosed',
        SYNC_FAILED: 'syncFailed',
    };
    const triggerKey = triggerKeyMap[type];
    if (!triggerKey) return { sentCount: 0 };

    try {
        const allSubs = await db.PushNotificationSubscription.find({}).lean();
        const enabledSubs = (allSubs || []).filter(s => s && s.enabled !== false);
        if (!enabledSubs.length) return { sentCount: 0 };

        const [allUsers, allPrefs] = await Promise.all([
            db.User ? db.User.find({}).lean() : Promise.resolve([]),
            db.NotificationPreference ? db.NotificationPreference.find({}).lean() : Promise.resolve([]),
        ]);

        const userMap = new Map((allUsers || []).map(u => [String(u._id), u]));
        const prefMap = new Map((allPrefs || []).map(p => [p.scopeKey, p]));
        const globalBase = prefMap.has('GLOBAL')
            ? sanitizeNotificationPreferences(prefMap.get('GLOBAL'), getDefaultNotificationPreferences({ isAdmin: true }))
            : getDefaultNotificationPreferences({ isAdmin: true });

        const subsByOwner = new Map();
        for (const sub of enabledSubs) {
            const ownerKey = sub.userId ? String(sub.userId) : '__GLOBAL__';
            if (!subsByOwner.has(ownerKey)) subsByOwner.set(ownerKey, []);
            subsByOwner.get(ownerKey).push(sub);
        }

        let sentCount = 0;

        for (const [ownerKey, ownerSubs] of subsByOwner.entries()) {
            const userId = ownerKey === '__GLOBAL__' ? null : ownerKey;
            const userObj = userId ? userMap.get(userId) : null;
            const isAdmin = userId ? Boolean(userObj?.admin) : true;

            // Don't notify the actor who just toggled the shared bill themselves
            if (type === 'SHARED_BILL_PAID' && actorUserId && userId && String(actorUserId) === String(userId)) {
                continue;
            }
            // Only admins receive sync failure alerts
            if (type === 'SYNC_FAILED' && !isAdmin) {
                continue;
            }

            const userPrefDoc = userId ? prefMap.get(`user:${userId}`) : null;
            const prefs = userPrefDoc
                ? sanitizeNotificationPreferences(userPrefDoc, globalBase)
                : {
                    ...globalBase,
                    filters: {
                        ...globalBase.filters,
                        billScope: userId && !isAdmin ? 'MINE' : globalBase.filters.billScope,
                    },
                };

            if (isNotificationMuted(prefs, now)) continue;
            if (isWithinQuietHours(now, prefs.schedule?.quietHours)) continue;
            if (!prefs.triggers?.[triggerKey]?.enabled) continue;

            if (bill && (type === 'BILL_SYNCED' || type === 'SHARED_BILL_PAID')) {
                if (!billMatchesFilters(bill, prefs, userId)) continue;
            }

            const { deliveredCount } = await sendPushToSubscriptions(db, ownerSubs, {
                title,
                body,
                url,
                tag: type,
            });

            if (deliveredCount > 0) {
                sentCount++;
                const reminder = new db.BillReminder({
                    title,
                    body,
                    status: 'CREATED',
                    reason: type,
                    deliveryStatus: 'DELIVERED',
                    deliveredCount,
                    dedupeKey: `${type.toLowerCase()}:${bill?._id || 'sys'}:${Date.now()}:${ownerKey}`,
                    userId: userId || null,
                    dueDate: bill?.dueDate || null,
                    daysBeforeDue: null,
                    activeBill: bill?._id || null,
                    notifiedAt: now,
                });
                await reminder.save();
            }
        }

        return { sentCount };
    } catch (err) {
        logger.error({ err, eventType: type }, 'Real-time event notification failed');
        return { sentCount: 0, error: err.message };
    }
}

/**
 * Send a test push notification directly to specific subscriptions and record it in history.
 */
export async function sendTestPushNotification(db, { subscriptions = [], userId = null, title, body }) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidMailto = process.env.VAPID_MAILTO;

    if (!vapidPublicKey || !vapidPrivateKey || !vapidMailto) {
        return { deliveredCount: 0, error: 'Credenciais VAPID não configuradas no servidor.' };
    }

    const enabledSubs = (subscriptions || []).filter(s => s && s.enabled !== false);
    if (!enabledSubs.length) {
        return { deliveredCount: 0, error: 'Nenhum dispositivo ativo encontrado para enviar o teste.' };
    }

    const pushTitle = title || 'Lembrador de Contas — Teste';
    const pushBody = body || 'Suas notificações push estão funcionando corretamente!';

    const { deliveredCount } = await sendPushToSubscriptions(db, enabledSubs, {
        title: pushTitle,
        body: pushBody,
        url: '/notificacoes',
        tag: 'TEST',
    });

    const reminder = new db.BillReminder({
        title: pushTitle,
        body: pushBody,
        status: 'CREATED',
        reason: 'TEST',
        deliveryStatus: deliveredCount > 0 ? 'DELIVERED' : 'FAILED',
        deliveredCount,
        dedupeKey: `test:${Date.now()}:${userId || 'anon'}`,
        userId: userId || null,
        notifiedAt: new Date(),
    });
    await reminder.save();

    return { deliveredCount };
}

/**
 * Send a push notification to a pre-fetched list of active subscriptions in parallel.
 * Returns delivered count and IDs of expired subscriptions removed from DB.
 */
export async function sendPushToSubscriptions(db, subscriptions, { title, body, url = '/carteira', tag = 'lembrador-contas' }) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidMailto = process.env.VAPID_MAILTO;
    let deliveredCount = 0;
    const expiredSubs = new Set();

    if (!subscriptions.length) {
        return { deliveredCount, expiredSubs };
    }

    const payload = JSON.stringify({ title, body, url, tag });
    const vapidOptions = {
        vapidDetails: { subject: `mailto:${vapidMailto}`, publicKey: vapidPublicKey, privateKey: vapidPrivateKey }
    };

    await Promise.allSettled(subscriptions.map(async (sub) => {
        try {
            await WebPush.sendNotification(
                {
                    endpoint: sub.endpoint,
                    keys: {
                        p256dh: sub.keys.p256dh,
                        auth: sub.keys.auth
                    }
                },
                payload,
                vapidOptions
            );
            deliveredCount++;
            if (sub._id && typeof db.PushNotificationSubscription?.findOneAndUpdate === 'function') {
                db.PushNotificationSubscription.findOneAndUpdate(
                    { _id: sub._id },
                    { $set: { lastUsedAt: new Date() } }
                ).catch(() => {});
            }
            logger.debug('Push notification delivered');
        } catch (err) {
            if (err.statusCode === 410 || err.statusCode === 404) {
                logger.warn({ statusCode: err.statusCode }, 'Push subscription expired; removing it');
                expiredSubs.add(sub);
                await db.PushNotificationSubscription.deleteOne({ _id: sub._id });
            } else {
                logger.error({ errorName: err.name, statusCode: err.statusCode }, 'Failed to send push notification');
            }
        }
    }));

    return { deliveredCount, expiredSubs };
}

/**
 * Clean up expired or gone subscriptions.
 */
async function cleanupExpiredSubscriptions(db) {
    try {
        const now = new Date();
        if (typeof db.PushNotificationSubscription.deleteMany === 'function') {
            const result = await db.PushNotificationSubscription.deleteMany({
                expirationTime: { $ne: null, $lt: now }
            });
            const removed = result?.deletedCount || 0;
            if (removed > 0) {
                logger.info({ removedCount: removed }, 'Cleaned up expired push subscriptions');
            }
            return;
        }

        const subscriptions = await db.PushNotificationSubscription.find({}).lean();
        let removed = 0;

        for (const sub of subscriptions) {
            if (sub.expirationTime && new Date(sub.expirationTime) < now) {
                await db.PushNotificationSubscription.deleteOne({ _id: sub._id });
                logger.info('Removed expired push subscription');
                removed++;
            }
        }

        if (removed > 0) {
            logger.info({ removedCount: removed }, 'Cleaned up expired push subscriptions');
        }
    } catch (err) {
        logger.error({ err }, 'Failed to clean up expired push subscriptions');
    }
}
