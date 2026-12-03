import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import http from 'http';
import app from '../app.js';
import { mockData, resetMockData } from './setup.js';
import {
    computeClosedPeriods,
    getBillPeriodKey,
    sortPeriodKeys,
} from '../util/periodLock.js';
import { computeClosedPeriodsSet } from '../../client/src/lib/format.ts';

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

describe('Closed Period Locking', () => {
    beforeEach(() => {
        resetMockData();
    });

    test('computeClosedPeriods marks a period closed only when it has bills and all are PAID (grouped by dueDate month)', () => {
        const bills = [
            // 10/2026: all paid -> CLOSED
            { name: 'Luz', status: 'PAID', referencePeriod: '10/2026', dueDate: new Date('2026-10-10T12:00:00.000Z') },
            { name: 'Água', status: 'PAID', referencePeriod: '09/2026', dueDate: new Date('2026-10-05T12:00:00.000Z') },
            // 11/2026: 1 paid + 1 unpaid -> OPEN
            { name: 'Luz', status: 'PAID', referencePeriod: '11/2026', dueDate: new Date('2026-11-10T12:00:00.000Z') },
            { name: 'Internet', status: 'UNPAID', referencePeriod: '11/2026', dueDate: new Date('2026-11-15T12:00:00.000Z') },
            // 12/2026: fallback to referencePeriod (no dueDate), all paid -> CLOSED
            { name: 'Condomínio', status: 'PAID', referencePeriod: '12/2026', dueDate: null },
        ];

        const serverClosed = computeClosedPeriods(bills);
        expect(sortPeriodKeys(serverClosed)).toEqual(['10/2026', '12/2026']);
        expect(getBillPeriodKey(bills[1])).toBe('10/2026');

        // Client helper matches backend logic
        const clientClosed = computeClosedPeriodsSet(
            bills.map(b => ({
                status: b.status,
                referencePeriod: b.referencePeriod,
                dueDate: b.dueDate ? b.dueDate.toISOString() : null,
            }))
        );
        expect(Array.from(clientClosed).sort()).toEqual(['10/2026', '12/2026']);
    });

    test('GET /api/bootstrap includes closedPeriods for fully paid periods', async () => {
        mockData.activeBills.push(
            { _id: '507f1f77bcf86cd799439101', name: 'Luz', value: 200, status: 'PAID', referencePeriod: '10/2026' },
            { _id: '507f1f77bcf86cd799439102', name: 'Água', value: 90, status: 'PAID', referencePeriod: '10/2026' },
            { _id: '507f1f77bcf86cd799439103', name: 'Luz', value: 210, status: 'UNPAID', referencePeriod: '11/2026' }
        );

        const res = await fetch(`${baseUrl}/api/bootstrap`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.closedPeriods).toEqual(['10/2026']);
    });

    test('Blocks PATCH, POST, DELETE on closed period without confirmation (423), and allows with confirmClosedPeriod', async () => {
        const billId = '507f1f77bcf86cd799439201';
        mockData.activeBills.push({
            _id: billId,
            name: 'Energia',
            value: 200,
            status: 'PAID',
            paymentType: 'PIX',
            referencePeriod: '10/2026',
            dueDate: new Date('2026-10-10T12:00:00.000Z'),
            users: [],
        });

        // 1. PATCH without confirmation -> 423
        const blockedPatch = await fetch(`${baseUrl}/api/active-bills/${billId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: 250 }),
        });
        expect(blockedPatch.status).toBe(423);
        const blockedPatchBody = await blockedPatch.json();
        expect(blockedPatchBody.code).toBe('PERIOD_CLOSED');
        expect(blockedPatchBody.closedPeriods).toEqual(['10/2026']);
        expect(blockedPatchBody.requiresConfirmation).toBe(true);
        expect(mockData.activeBills[0].value).toBe(200);

        // 2. PATCH with confirmation -> 200
        const okPatch = await fetch(`${baseUrl}/api/active-bills/${billId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: 250, confirmClosedPeriod: true }),
        });
        expect(okPatch.status).toBe(200);
        expect(mockData.activeBills[0].value).toBe(250);

        // 3. POST new bill into closed period without confirmation -> 423
        const blockedPost = await fetch(`${baseUrl}/api/active-bills`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Taxa Extra',
                value: 50,
                dueDate: '2026-10-20T12:00:00.000Z',
                referencePeriod: '10/2026',
                status: 'UNPAID',
            }),
        });
        expect(blockedPost.status).toBe(423);

        // 4. POST new bill into closed period WITH confirmation -> 201
        const okPost = await fetch(`${baseUrl}/api/active-bills`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: 'Taxa Extra',
                value: 50,
                dueDate: '2026-10-20T12:00:00.000Z',
                referencePeriod: '10/2026',
                status: 'PAID',
                confirmClosedPeriod: true,
            }),
        });
        expect(okPost.status).toBe(201);

        // 5. DELETE without confirmation -> 423
        const blockedDelete = await fetch(`${baseUrl}/api/active-bills/${billId}`, {
            method: 'DELETE',
        });
        expect(blockedDelete.status).toBe(423);
        expect(mockData.activeBills.find(b => b._id === billId)).toBeTruthy();

        // 6. DELETE with confirmation via query param -> 200
        const okDelete = await fetch(`${baseUrl}/api/active-bills/${billId}?confirmClosedPeriod=true`, {
            method: 'DELETE',
        });
        expect(okDelete.status).toBe(200);
        expect(mockData.activeBills.find(b => b._id === billId)).toBeUndefined();
    });

    test('Non-admin user cannot edit a closed period even when sending confirmClosedPeriod: true', async () => {
        const prevPass = process.env.APP_PASSWORD;
        process.env.APP_PASSWORD = 'secret-test-password';
        try {
            const billId = '507f1f77bcf86cd799439301';
            mockData.activeBills.push({
                _id: billId,
                name: 'Energia',
                value: 200,
                status: 'PAID',
                paymentType: 'PIX',
                referencePeriod: '10/2026',
                users: [],
            });

            // Login as non-admin user (from setup.js mock users: user@example.com has admin: false)
            const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: 'user@example.com', password: 'secret-test-password' }),
            });
            expect(loginRes.status).toBe(200);
            const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] || '';

            const patchRes = await fetch(`${baseUrl}/api/active-bills/${billId}`, {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json',
                    Cookie: cookie,
                },
                body: JSON.stringify({ value: 999, confirmClosedPeriod: true }),
            });
            expect(patchRes.status).toBe(403);
            expect(mockData.activeBills[0].value).toBe(200);
        } finally {
            if (prevPass === undefined) delete process.env.APP_PASSWORD;
            else process.env.APP_PASSWORD = prevPass;
        }
    });

    test('POST /api/sync skips closed periods by default and allows overwriting only with confirmClosedPeriod', async () => {
        mockData.tables.push({
            _id: 'table-closed-test',
            name: 'Internet',
            data: [{ period: { month: 10, year: 2026 }, value: 199.9 }],
        });
        mockData.bills.push({
            _id: '507f1f77bcf86cd799439401',
            name: 'Vivo Fibra',
            company: 'Vivo',
            dueDay: 10,
            type: 'RECURRENT_SERVICE',
            valueSourceType: 'TABLE',
            valueSourceId: 'table-closed-test',
            paymentType: 'PIX',
            status: 'ACTIVE',
            users: [],
        });
        // Existing paid bill closes 10/2026
        mockData.activeBills.push({
            _id: '507f1f77bcf86cd799439402',
            name: 'Vivo Fibra',
            value: 149.9,
            status: 'PAID',
            paymentType: 'PIX',
            referencePeriod: '10/2026',
            dueDate: new Date(2026, 9, 10),
            users: [],
        });

        // Default sync should protect 10/2026 and NOT overwrite value 149.9 -> 199.9
        const syncRes = await fetch(`${baseUrl}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ periods: [{ month: 9, year: 2026 }] }),
        });
        expect(syncRes.status).toBe(200);
        const syncJson = await syncRes.json();
        expect(syncJson.skippedClosedCount).toBe(1);
        expect(syncJson.skippedClosedPeriods).toEqual(['10/2026']);
        expect(mockData.activeBills[0].value).toBe(149.9);

        // Confirmed admin sync updates the closed period
        const forcedSyncRes = await fetch(`${baseUrl}/api/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                periods: [{ month: 9, year: 2026 }],
                confirmClosedPeriod: true,
            }),
        });
        expect(forcedSyncRes.status).toBe(200);
        const forcedJson = await forcedSyncRes.json();
        expect(forcedJson.skippedClosedCount).toBe(0);
        expect(forcedJson.processedCount).toBe(1);
        expect(mockData.activeBills[0].value).toBe(199.9);
    });
});
