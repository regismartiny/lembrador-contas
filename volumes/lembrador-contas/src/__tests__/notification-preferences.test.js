import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import http from 'http';
import app from '../app.js';
import { mockData, resetMockData } from './setup.js';
import {
    getDefaultNotificationPreferences,
    sanitizeNotificationPreferences,
    isWithinQuietHours,
    isWeekdayAllowed,
    isWithinPreferredTimeWindow,
    evaluateBillRemindersForPrefs,
    computeNextScheduledPreview,
    dispatchEventNotification,
    checkAndNotify,
} from '../util/notificationScheduler.js';

let server;
let baseUrl;

beforeAll(() => {
    return new Promise((resolve) => {
        server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            baseUrl = `http://127.0.0.1:${port}`;
            resolve();
        });
    });
});

afterAll(() => {
    return new Promise((resolve) => server.close(resolve));
});

describe('Notification preferences & schedule helpers', () => {
    test('sanitizeNotificationPreferences normalizes times, daysBefore, weekdays, and bounds', () => {
        const sanitized = sanitizeNotificationPreferences({
            enabled: true,
            triggers: {
                upcomingDue: { enabled: true, daysBefore: [1, 7, 3, 7, 99, -2] },
                overdue: { enabled: true, repeatEveryDays: 2, maxRepeats: 4 },
                digest: { enabled: true, frequency: 'WEEKLY', weeklyDay: 1 },
            },
            schedule: {
                preferredTimes: ['18:00', '09:00', 'invalid', '09:00'],
                quietHours: { enabled: true, start: '22:30', end: '07:30' },
                allowedWeekdays: [5, 1, 2, 3, 4, 1],
                grouping: 'DAILY_GROUPED',
            },
            filters: {
                billScope: 'MINE',
                paymentTypes: ['PIX', 'INVALID'],
                minValue: 50,
                mutedBillIds: ['bill-1', 'bill-1', ''],
            },
        });

        expect(sanitized.triggers.upcomingDue.daysBefore).toEqual([7, 3, 1]);
        expect(sanitized.triggers.overdue.repeatEveryDays).toBe(2);
        expect(sanitized.triggers.overdue.maxRepeats).toBe(4);
        expect(sanitized.schedule.preferredTimes).toEqual(['09:00', '18:00']);
        expect(sanitized.schedule.allowedWeekdays).toEqual([1, 2, 3, 4, 5]);
        expect(sanitized.schedule.grouping).toBe('DAILY_GROUPED');
        expect(sanitized.filters.paymentTypes).toEqual(['PIX']);
        expect(sanitized.filters.minValue).toBe(50);
        expect(sanitized.filters.mutedBillIds).toEqual(['bill-1']);
    });

    test('isWithinQuietHours handles overnight and daytime ranges', () => {
        const overnight = { enabled: true, start: '22:00', end: '08:00' };
        expect(isWithinQuietHours(new Date(2026, 11, 3, 23, 15), overnight)).toBe(true);
        expect(isWithinQuietHours(new Date(2026, 11, 3, 6, 45), overnight)).toBe(true);
        expect(isWithinQuietHours(new Date(2026, 11, 3, 9, 0), overnight)).toBe(false);

        const daytime = { enabled: true, start: '12:00', end: '14:00' };
        expect(isWithinQuietHours(new Date(2026, 11, 3, 13, 0), daytime)).toBe(true);
        expect(isWithinQuietHours(new Date(2026, 11, 3, 15, 0), daytime)).toBe(false);
    });

    test('isWeekdayAllowed and isWithinPreferredTimeWindow match configured slots', () => {
        // 2026-12-03 is Thursday (day 4)
        const thuMorning = new Date(2026, 11, 3, 9, 20);
        expect(isWeekdayAllowed(thuMorning, [1, 2, 3, 4, 5])).toBe(true);
        expect(isWeekdayAllowed(thuMorning, [0, 6])).toBe(false);
        expect(isWithinPreferredTimeWindow(thuMorning, ['09:00', '18:00'])).toBe(true);
        expect(isWithinPreferredTimeWindow(new Date(2026, 11, 3, 14, 0), ['09:00', '18:00'])).toBe(false);
    });

    test('evaluateBillRemindersForPrefs evaluates upcoming milestones, due today, overdue, filters, and digest', () => {
        const now = new Date(2026, 11, 3, 9, 10); // Thu 09:10
        const prefs = getDefaultNotificationPreferences({ isAdmin: false, billScope: 'MINE' });
        prefs.triggers.upcomingDue = { enabled: true, daysBefore: [7, 3, 1] };
        prefs.triggers.overdue = { enabled: true, repeatEveryDays: 1, maxRepeats: 3 };
        prefs.triggers.digest = { enabled: true, frequency: 'DAILY', weeklyDay: 1 };
        prefs.filters.paymentTypes = ['PIX'];
        prefs.filters.minValue = 30;
        prefs.filters.mutedBillIds = ['muted-bill'];

        const bills = [
            // Matches 3 days before
            { _id: 'b1', billId: 'cat-1', name: 'Luz', status: 'UNPAID', paymentType: 'PIX', value: 180, users: ['u1'], dueDate: new Date(2026, 11, 6) },
            // Matches due today
            { _id: 'b2', billId: 'cat-2', name: 'Água', status: 'UNPAID', paymentType: 'PIX', value: 90, users: ['u1'], dueDate: new Date(2026, 11, 3) },
            // Matches overdue (2 days overdue)
            { _id: 'b3', billId: 'cat-3', name: 'Internet', status: 'UNPAID', paymentType: 'PIX', value: 120, users: ['u1'], dueDate: new Date(2026, 11, 1) },
            // Filtered out: DINHEIRO
            { _id: 'b4', billId: 'cat-4', name: 'Gás', status: 'UNPAID', paymentType: 'DINHEIRO', value: 110, users: ['u1'], dueDate: new Date(2026, 11, 3) },
            // Filtered out: below minValue
            { _id: 'b5', billId: 'cat-5', name: 'Streaming', status: 'UNPAID', paymentType: 'PIX', value: 15, users: ['u1'], dueDate: new Date(2026, 11, 3) },
            // Filtered out: muted bill
            { _id: 'b6', billId: 'muted-bill', name: 'Silenciada', status: 'UNPAID', paymentType: 'PIX', value: 200, users: ['u1'], dueDate: new Date(2026, 11, 3) },
            // Filtered out: belongs to another user (billScope = MINE)
            { _id: 'b7', billId: 'cat-7', name: 'Outro Morador', status: 'UNPAID', paymentType: 'PIX', value: 200, users: ['u2'], dueDate: new Date(2026, 11, 3) },
        ];

        const { notifications, skippedReason } = evaluateBillRemindersForPrefs({
            bills,
            prefs,
            now,
            userId: 'u1',
        });

        expect(skippedReason).toBeNull();
        const reasons = notifications.map(n => n.reason);
        expect(reasons).toContain('UPCOMING_DUE');
        expect(reasons).toContain('DUE_TODAY');
        expect(reasons).toContain('OVERDUE');
        expect(reasons).toContain('DIGEST');
        expect(notifications).toHaveLength(4);
    });

    test('computeNextScheduledPreview returns next send slot and eligible upcoming items', () => {
        const now = new Date(2026, 11, 3, 10, 0); // Thu 10:00 (past 09:00 slot)
        const prefs = getDefaultNotificationPreferences({ isAdmin: true });
        prefs.schedule.preferredTimes = ['09:00', '18:00'];

        const bills = [
            { _id: 'b1', name: 'Energia', status: 'UNPAID', paymentType: 'PIX', value: 220, dueDate: new Date(2026, 11, 4) },
        ];

        const preview = computeNextScheduledPreview({ bills, prefs, now });
        expect(preview.muted).toBe(false);
        expect(preview.eligibleCount).toBe(1);
        expect(preview.nextSlot).toBeTruthy();
        expect(new Date(preview.nextSlot).getHours()).toBe(18);
    });
});

describe('Notification API v1 routes (/api/notifications/*)', () => {
    let prevAppPassword;

    beforeEach(() => {
        resetMockData();
        prevAppPassword = process.env.APP_PASSWORD;
        delete process.env.APP_PASSWORD;
        process.env.VAPID_PUBLIC_KEY = 'pub-key';
        process.env.VAPID_PRIVATE_KEY = 'priv-key';
        process.env.VAPID_MAILTO = 'admin@example.com';
    });

    afterEach(() => {
        if (prevAppPassword === undefined) delete process.env.APP_PASSWORD;
        else process.env.APP_PASSWORD = prevAppPassword;
        delete process.env.VAPID_PUBLIC_KEY;
        delete process.env.VAPID_PRIVATE_KEY;
        delete process.env.VAPID_MAILTO;
    });

    test('GET /api/notifications/settings returns defaults, devices, history, and preview', async () => {
        mockData.pushSubscriptions.push({
            _id: 'sub-1',
            endpoint: 'https://push.example.com/device-1',
            keys: { p256dh: 'k1', auth: 'a1' },
            deviceLabel: 'Chrome — Windows',
            enabled: true,
        });
        mockData.activeBills.push({
            _id: 'ab-1',
            name: 'Luz',
            status: 'UNPAID',
            paymentType: 'PIX',
            value: 150,
            dueDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
        });

        const res = await fetch(`${baseUrl}/api/notifications/settings?endpoint=${encodeURIComponent('https://push.example.com/device-1')}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.preferences).toBeTruthy();
        expect(body.devices).toHaveLength(1);
        expect(body.devices[0].isCurrentDevice).toBe(true);
        expect(body.devices[0].deviceLabel).toBe('Chrome — Windows');
        expect(body.vapidConfigured).toBe(true);
        expect(body.preview.eligibleCount).toBe(1);
    });

    test('PUT /api/notifications/settings persists preferences and returns updated preview', async () => {
        const res = await fetch(`${baseUrl}/api/notifications/settings`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                scope: 'GLOBAL',
                preferences: {
                    enabled: true,
                    triggers: {
                        upcomingDue: { enabled: true, daysBefore: [10, 5, 1] },
                        dueToday: { enabled: true },
                        overdue: { enabled: false, repeatEveryDays: 2, maxRepeats: 3 },
                    },
                    schedule: {
                        preferredTimes: ['08:30', '19:00'],
                        quietHours: { enabled: true, start: '21:00', end: '07:00' },
                        allowedWeekdays: [1, 2, 3, 4, 5],
                        grouping: 'DAILY_GROUPED',
                    },
                    filters: {
                        billScope: 'ALL',
                        paymentTypes: ['PIX'],
                        minValue: 100,
                        mutedBillIds: ['bill-x'],
                    },
                },
            }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.saved).toBe(true);
        expect(body.preferences.triggers.upcomingDue.daysBefore).toEqual([10, 5, 1]);
        expect(body.preferences.schedule.grouping).toBe('DAILY_GROUPED');
        expect(body.preferences.filters.minValue).toBe(100);
    });

    test('device toggle, rename, delete, test push, trigger-check, and history clear work end-to-end', async () => {
        const validId = '507f1f77bcf86cd799439011';
        mockData.pushSubscriptions.push({
            _id: validId,
            endpoint: 'https://push.example.com/device-99',
            keys: { p256dh: 'k99', auth: 'a99' },
            deviceLabel: 'Meu Celular',
            enabled: true,
        });

        // Rename
        const renameRes = await fetch(`${baseUrl}/api/notifications/devices/${validId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceLabel: 'Pixel 9' }),
        });
        expect(renameRes.status).toBe(200);
        expect((await renameRes.json()).device.deviceLabel).toBe('Pixel 9');

        // Send test push
        const testRes = await fetch(`${baseUrl}/api/notifications/test`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: 'https://push.example.com/device-99' }),
        });
        expect(testRes.status).toBe(200);
        expect((await testRes.json()).deliveredCount).toBe(1);
        expect(mockData.reminders.some(r => r.reason === 'TEST')).toBe(true);

        // Toggle off
        const toggleRes = await fetch(`${baseUrl}/api/notifications/devices/${validId}/toggle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
        });
        expect(toggleRes.status).toBe(200);
        expect((await toggleRes.json()).device.enabled).toBe(false);

        // Clear history
        const clearRes = await fetch(`${baseUrl}/api/notifications/history?all=true`, {
            method: 'DELETE',
        });
        expect(clearRes.status).toBe(200);
        expect(mockData.reminders).toHaveLength(0);

        // Delete device
        const delRes = await fetch(`${baseUrl}/api/notifications/devices/${validId}`, {
            method: 'DELETE',
        });
        expect(delRes.status).toBe(200);
        expect(mockData.pushSubscriptions).toHaveLength(0);
    });

    test('dispatchEventNotification skips actor on SHARED_BILL_PAID and respects preferences', async () => {
        const dbMock = {
            PushNotificationSubscription: {
                find: () => ({
                    lean: () => Promise.resolve([
                        { _id: 's1', userId: 'u1', endpoint: 'https://push.example.com/u1', keys: { p256dh: 'k', auth: 'a' }, enabled: true },
                        { _id: 's2', userId: 'u2', endpoint: 'https://push.example.com/u2', keys: { p256dh: 'k', auth: 'a' }, enabled: true },
                    ]),
                }),
            },
            User: {
                find: () => ({
                    lean: () => Promise.resolve([
                        { _id: 'u1', name: 'Alice', admin: true },
                        { _id: 'u2', name: 'Bob', admin: false },
                    ]),
                }),
            },
            NotificationPreference: {
                find: () => ({ lean: () => Promise.resolve([]) }),
            },
            BillReminder: class {
                constructor(d) { Object.assign(this, d); }
                save() { mockData.reminders.push(this); return Promise.resolve(this); }
            },
        };

        const result = await dispatchEventNotification(dbMock, {
            type: 'SHARED_BILL_PAID',
            title: 'Conta compartilhada paga',
            body: 'Alice marcou como paga a conta "Aluguel".',
            bill: { _id: 'ab-shared', name: 'Aluguel', users: ['u1', 'u2'], paymentType: 'PIX', value: 1500 },
            actorUserId: 'u1',
            now: new Date(2026, 11, 3, 14, 0),
        });

        expect(result.sentCount).toBe(1);
        expect(mockData.reminders).toHaveLength(1);
        expect(mockData.reminders[0].userId).toBe('u2');
        expect(mockData.reminders[0].reason).toBe('SHARED_BILL_PAID');
    });

    test('checkAndNotify groups multiple alerts when grouping is DAILY_GROUPED', async () => {
        const saved = [];
        const tomorrow = new Date(2026, 11, 4);
        const now = new Date(2026, 11, 3, 9, 15);
        const dbMock = {
            ActiveBill: {
                find: () => ({
                    lean: () => Promise.resolve([
                        { _id: 'b1', name: 'Luz', status: 'UNPAID', paymentType: 'PIX', value: 150, dueDate: tomorrow },
                        { _id: 'b2', name: 'Água', status: 'UNPAID', paymentType: 'PIX', value: 80, dueDate: tomorrow },
                    ]),
                }),
            },
            User: { find: () => ({ lean: () => Promise.resolve([]) }) },
            NotificationPreference: {
                find: () => ({
                    lean: () => Promise.resolve([
                        {
                            scopeKey: 'GLOBAL',
                            enabled: true,
                            triggers: { upcomingDue: { enabled: true, daysBefore: [1] } },
                            schedule: { preferredTimes: ['09:00'], allowedWeekdays: [0, 1, 2, 3, 4, 5, 6], grouping: 'DAILY_GROUPED' },
                        },
                    ]),
                }),
            },
            PushNotificationSubscription: {
                find: () => ({
                    lean: () => Promise.resolve([
                        { _id: 'sub-g', endpoint: 'https://push.example.com/g', keys: { p256dh: 'k', auth: 'a' }, enabled: true },
                    ]),
                }),
            },
            BillReminder: class {
                constructor(d) { Object.assign(this, d); }
                save() { saved.push(this); return Promise.resolve(this); }
                static find() { return { lean: () => Promise.resolve([]) }; }
            },
        };

        const res = await checkAndNotify(dbMock, 3, { now });
        expect(res.sentCount).toBe(1); // 1 grouped push for both bills
        expect(saved).toHaveLength(2); // 2 dedupe records saved
    });
});
