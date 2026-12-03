import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import http from 'http';
import fs from 'fs';
import path from 'path';
import app from '../app.js';
import { mockData, resetMockData } from './setup.js';
import { extractPaymentCodesFromPDF } from '../parser/corsanEmailParser.js';
import { extractPaymentCodesFromHTML } from '../parser/cpflEmailParser.js';
import {
    buildChronologicalPeriods,
    shiftRefPeriod,
    normalizeRefPeriod,
    refPeriodToMonthInput,
    monthInputToRefPeriod,
} from '../../client/src/lib/format.ts';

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

describe('Household Wallet API v1 & SPA', () => {
    beforeEach(() => {
        resetMockData();
    });

    test('GET /carteira serves the built React 19 Household Wallet SPA shell', async () => {
        const res = await fetch(`${baseUrl}/carteira`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('<div id="root"></div>');
        expect(html).toContain('Lembrador de Contas');
    });

    test('GET /api/session returns session status and CSRF token', async () => {
        const res = await fetch(`${baseUrl}/api/session`);
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.authenticated).toBe(true);
        expect(json.isAdmin).toBe(true);
        expect(typeof json.csrfToken).toBe('string');
    });

    test('GET /api/session grants admin permission in local mode when APP_PASSWORD is empty or whitespace', async () => {
        const prev = process.env.APP_PASSWORD;
        try {
            process.env.APP_PASSWORD = '   ';
            const res = await fetch(`${baseUrl}/api/session`);
            expect(res.status).toBe(200);
            const json = await res.json();
            expect(json.authenticated).toBe(true);
            expect(json.authDisabled).toBe(true);
            expect(json.isAdmin).toBe(true);

            const statsRes = await fetch(`${baseUrl}/api/backup/stats`);
            expect(statsRes.status).toBe(200);
            const statsJson = await statsRes.json();
            expect(statsJson.stats).toBeDefined();
        } finally {
            if (prev === undefined) delete process.env.APP_PASSWORD;
            else process.env.APP_PASSWORD = prev;
        }
    });

    test('GET /api/bootstrap hydrates active bills, prevValue delta, and residents', async () => {
        const userId = '507f1f77bcf86cd799439001';
        mockData.users.push({
            _id: userId,
            name: 'Regis',
            email: 'regis@example.com',
            admin: true,
            status: 'ACTIVE',
        });
        mockData.activeBills.push(
            {
                _id: '507f1f77bcf86cd799439010',
                name: 'Energia Elétrica',
                value: 200,
                status: 'PAID',
                paymentType: 'PIX',
                referencePeriod: '10/2026',
                users: [userId],
            },
            {
                _id: '507f1f77bcf86cd799439011',
                name: 'Energia Elétrica',
                value: 240,
                status: 'UNPAID',
                paymentType: 'PIX',
                referencePeriod: '11/2026',
                pixCode: '00020126580014BR.GOV.BCB.PIX0136chave-teste',
                users: [userId],
            }
        );

        const res = await fetch(`${baseUrl}/api/bootstrap`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.users).toHaveLength(1);
        expect(body.activeBills).toHaveLength(2);
        const novBill = body.activeBills.find(b => b.referencePeriod === '11/2026');
        expect(novBill.prevValue).toBe(200);
        expect(novBill.pixCode).toContain('000201');
    });

    test('POST /api/active-bills/:id/toggle-paid records paidAt and paidBy, and clears on unpay', async () => {
        const billId = '507f1f77bcf86cd799439021';
        mockData.activeBills.push({
            _id: billId,
            name: 'Água CORSAN',
            value: 115.5,
            status: 'UNPAID',
            paymentType: 'PIX',
            referencePeriod: '11/2026',
            users: [],
        });

        const payRes = await fetch(`${baseUrl}/api/active-bills/${billId}/toggle-paid`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paid: true }),
        });
        expect(payRes.status).toBe(200);
        const paidJson = await payRes.json();
        expect(paidJson.activeBill.status).toBe('PAID');
        expect(paidJson.activeBill.paidAt).toBeTruthy();
        expect(paidJson.activeBill.paidBy).toBeTruthy();
        expect(paidJson.periodClosed).toBe(true);

        // Now that the period is closed, unpaying without confirmation must be blocked (423)
        const blockedUnpayRes = await fetch(`${baseUrl}/api/active-bills/${billId}/toggle-paid`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paid: false }),
        });
        expect(blockedUnpayRes.status).toBe(423);

        // With explicit admin confirmation, unpaying succeeds and reopens the period
        const unpayRes = await fetch(`${baseUrl}/api/active-bills/${billId}/toggle-paid`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ paid: false, confirmClosedPeriod: true }),
        });
        expect(unpayRes.status).toBe(200);
        const unpaidJson = await unpayRes.json();
        expect(unpaidJson.activeBill.status).toBe('UNPAID');
        expect(unpaidJson.activeBill.paidAt).toBeNull();
        expect(unpaidJson.activeBill.paidBy).toBe('');
        expect(unpaidJson.periodClosed).toBe(false);
    });

    test('POST /api/active-bills/pay-batch marks multiple bills as PAID with history', async () => {
        const id1 = '507f1f77bcf86cd799439031';
        const id2 = '507f1f77bcf86cd799439032';
        mockData.activeBills.push(
            { _id: id1, name: 'Conta 1', value: 50, status: 'UNPAID', referencePeriod: '11/2026' },
            { _id: id2, name: 'Conta 2', value: 80, status: 'UNPAID', referencePeriod: '11/2026' }
        );

        const res = await fetch(`${baseUrl}/api/active-bills/pay-batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [id1, id2] }),
        });
        expect(res.status).toBe(200);
        const json = await res.json();
        expect(json.updatedCount).toBe(2);
        expect(mockData.activeBills.find(b => b._id === id1).status).toBe('PAID');
        expect(mockData.activeBills.find(b => b._id === id2).paidAt).toBeInstanceOf(Date);
    });

    test('GET /api/active-bills/:id/pdf streams valid attached PDF inline and blocks path traversal', async () => {
        const downloadsDir = path.resolve(process.cwd(), 'downloads');
        fs.mkdirSync(downloadsDir, { recursive: true });
        const tempPdfName = `test_invoice_${Date.now()}.pdf`;
        const tempPdfPath = path.join(downloadsDir, tempPdfName);
        fs.writeFileSync(tempPdfPath, Buffer.from('%PDF-1.4\n%Test Invoice PDF\n%%EOF'));

        try {
            const validBillId = '507f1f77bcf86cd799439041';
            const traversalBillId = '507f1f77bcf86cd799439042';
            mockData.activeBills.push(
                {
                    _id: validBillId,
                    name: 'Fatura Água',
                    referencePeriod: '11/2026',
                    attachmentFilename: tempPdfName,
                },
                {
                    _id: traversalBillId,
                    name: 'Fatura Maliciosa',
                    referencePeriod: '11/2026',
                    attachmentFilename: '../package.json',
                }
            );

            const okRes = await fetch(`${baseUrl}/api/active-bills/${validBillId}/pdf`);
            expect(okRes.status).toBe(200);
            expect(okRes.headers.get('content-type')).toContain('application/pdf');
            const pdfBytes = Buffer.from(await okRes.arrayBuffer());
            expect(pdfBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');

            const blockedRes = await fetch(`${baseUrl}/api/active-bills/${traversalBillId}/pdf`);
            expect(blockedRes.status).toBe(404);
        } finally {
            if (fs.existsSync(tempPdfPath)) fs.unlinkSync(tempPdfPath);
        }
    });

    test('GET /api/sync/stream streams SSE progress events', async () => {
        mockData.tables.push({
            _id: 'table-sse',
            name: 'Internet',
            data: [{ period: { month: 11, year: 2026 }, value: 149.9 }],
        });
        mockData.bills.push({
            _id: '507f1f77bcf86cd799439051',
            name: 'Vivo Fibra',
            company: 'Vivo',
            dueDay: 10,
            type: 'RECURRENT_SERVICE',
            valueSourceType: 'TABLE',
            valueSourceId: 'table-sse',
            paymentType: 'PIX',
            status: 'ACTIVE',
            users: [],
        });

        const res = await fetch(`${baseUrl}/api/sync/stream?periods=${encodeURIComponent(JSON.stringify([{ month: 10, year: 2026 }]))}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('text/event-stream');
        const text = await res.text();
        expect(text).toContain('"stage":"started"');
        expect(text).toContain('"stage":"completed"');
    });

    test('PIX & barcode extractors detect EMVCo PIX payloads in PDF and HTML', () => {
        const samplePix = '00020126580014BR.GOV.BCB.PIX0136123e4567-e89b-12d3-a456-4266141740005204000053039865802BR';
        const pdfData = {
            Pages: [{
                Texts: [{ x: 1, y: 1, R: [{ T: encodeURIComponent(`Pague via PIX: ${samplePix}`) }] }],
            }],
        };
        expect(extractPaymentCodesFromPDF(pdfData).pixCode).toBe(samplePix);
        expect(extractPaymentCodesFromHTML(`<div>${samplePix}</div>`).pixCode).toBe(samplePix);
    });

    test('POST /api/emails normalizes CPF and matrícula digits for CORSAN_EMAIL connector', async () => {
        const res = await fetch(`${baseUrl}/api/emails`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                address: 'naoresponda@corsan.com.br',
                subject: 'Código de verificação',
                dataParser: 'CORSAN_EMAIL',
                cpf: '123.456.789-01',
                matricula: '654.321',
            }),
        });
        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.email.cpf).toBe('12345678901');
        expect(body.email.matricula).toBe('654321');
        expect(body.email.dataParser).toBe('CORSAN_EMAIL');
    });

    test('GET /api/bootstrap normalizes single-digit referencePeriod months to MM/YYYY', async () => {
        mockData.activeBills.push({
            _id: '507f1f77bcf86cd799439099',
            name: 'Energia Setembro',
            value: 180,
            status: 'PAID',
            paymentType: 'PIX',
            referencePeriod: '9/2026',
            users: [],
        });

        const res = await fetch(`${baseUrl}/api/bootstrap`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.activeBills[0].referencePeriod).toBe('09/2026');
    });

    test('Period helpers order past periods before current/future and preserve past months across user scopes', () => {
        expect(shiftRefPeriod('01/2026', -1)).toBe('12/2025');
        expect(shiftRefPeriod('12/2026', 1)).toBe('01/2027');
        expect(normalizeRefPeriod('9/2026')).toBe('09/2026');
        expect(refPeriodToMonthInput('09/2026')).toBe('2026-09');
        expect(monthInputToRefPeriod('2026-09')).toBe('09/2026');

        const sampleBills = [
            { _id: '1', name: 'Parcela 5', value: 100, status: 'UNPAID', paymentType: 'PIX', referencePeriod: '03/2027', users: ['u1'] },
            { _id: '2', name: 'Luz Set', value: 220, status: 'PAID', paymentType: 'PIX', referencePeriod: '9/2026', users: ['u2'] },
            { _id: '3', name: 'Luz Dez', value: 250, status: 'UNPAID', paymentType: 'PIX', referencePeriod: '12/2026', users: ['u1'] },
        ];

        // Scoped to u1, while viewing an arbitrary past period 06/2026, with current period 12/2026
        const periods = buildChronologicalPeriods(sampleBills, 'u1', '06/2026', '12/2026');
        const refs = periods.map(p => p.ref);
        expect(refs).toEqual([...refs].sort((a, b) => {
            const [ma, ya] = a.split('/').map(Number);
            const [mb, yb] = b.split('/').map(Number);
            return (ya * 12 + ma) - (yb * 12 + mb);
        }));
        // Includes navigated window (04/2026..08/2026), historical u2 bill (09/2026), current window (09/2026..03/2027)
        expect(refs).toContain('06/2026');
        expect(refs).toContain('09/2026');
        expect(refs).toContain('11/2026');
        expect(refs).toContain('12/2026');
        expect(refs).toContain('03/2027');
        expect(refs.indexOf('06/2026')).toBeLessThan(refs.indexOf('12/2026'));
        expect(refs.indexOf('12/2026')).toBeLessThan(refs.indexOf('03/2027'));
        expect(periods.find(p => p.ref === '09/2026').count).toBe(0);
        expect(periods.find(p => p.ref === '12/2026').unpaid).toBe(250);
    });
});
