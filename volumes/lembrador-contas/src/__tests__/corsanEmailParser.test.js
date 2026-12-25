import { mock, describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import path from 'path';

import corsanAuth, {
    CORSAN_B2C_TOKEN_URL,
} from '../util/corsanAuth.js';
import {
    fetch as corsanFetch,
    testConnector,
    fetchLinkedMatriculas,
    extractPDFBufferFromApiBody,
    extractTotalFromPDF,
    extractDueDateFromPDF,
    extractReferencePeriodFromPDF,
    extractPaymentCodesFromPDF,
    normalizeReferencePeriod,
    setParsePDFBuffer,
    clearSessionCache,
} from '../parser/corsanEmailParser.js';

function makePDFData(texts) {
    return {
        Pages: [{
            Texts: texts.map(([x, y, t]) => ({
                x,
                y,
                R: [{ T: encodeURIComponent(t) }],
            })),
        }],
    };
}

const PDF_FIXTURE_AEGEA_LAYOUT = makePDFData([
    [504, 755.92, 'TOTAL A PAGAR'],
    [505, 741.54, 'R$ 82,97'],
    [504, 755.92, 'VENCIMENTO'],
    [505, 704.54, '30/11/2026'],
    [327, 755.92, 'REFERÊNCIA'],
    [326, 741.54, '11/2026'],
]);

const _originalFetch = globalThis.fetch;

// Workspace-local temp base instead of os.tmpdir(): the system temp directory
// may be unwritable when tests run through a shim/spawn wrapper (EPERM on
// mkdtemp), while the project directory is always writable.
function makeTempDir(prefix) {
    const base = path.join(import.meta.dir, '.tmp');
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
}

function jsonResponse(obj, status = 200) {
    const str = JSON.stringify(obj);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => 'application/json' },
        text: () => Promise.resolve(str),
        json: () => Promise.resolve(obj),
        arrayBuffer: () => Promise.resolve(Buffer.from(str, 'utf8')),
    };
}

// ---------------------------------------------------------------------------
// PDF & Period Helpers
// ---------------------------------------------------------------------------

describe('corsanEmailParser PDF & period helpers', () => {
    test('extracts total, due date, reference period, and PIX from Aegea PDF layout', () => {
        expect(extractTotalFromPDF(PDF_FIXTURE_AEGEA_LAYOUT)).toBe(82.97);
        const due = extractDueDateFromPDF(PDF_FIXTURE_AEGEA_LAYOUT);
        expect(due.getDate()).toBe(30);
        expect(due.getMonth()).toBe(10);
        expect(due.getFullYear()).toBe(2026);
        expect(extractReferencePeriodFromPDF(PDF_FIXTURE_AEGEA_LAYOUT)).toBe('11/2026');

        const samplePix = '00020126580014BR.GOV.BCB.PIX0136chave-corsan-123456789012345204000053039865802BR';
        expect(extractPaymentCodesFromPDF(makePDFData([[1, 1, samplePix]])).pixCode).toBe(samplePix);
    });

    test('normalizes diverse referencePeriod strings including 2-digit years', () => {
        expect(normalizeReferencePeriod('11/2026')).toBe('11/2026');
        expect(normalizeReferencePeriod('8/2026')).toBe('08/2026');
        expect(normalizeReferencePeriod('2026-09')).toBe('09/2026');
        expect(normalizeReferencePeriod('Dezembro/26')).toBe('12/2026');
        expect(normalizeReferencePeriod('Setembro/2026')).toBe('09/2026');
    });

    test('decodes PDF bytes from raw binary and Aegea JSON envelopes', () => {
        const raw = Buffer.from('%PDF-1.7 corsan');
        expect(extractPDFBufferFromApiBody(raw)?.toString('ascii')).toBe('%PDF-1.7 corsan');
        const wrapped = JSON.stringify({ content: { bytes: raw.toString('base64'), nome: 'fatura.pdf' } });
        expect(extractPDFBufferFromApiBody(wrapped)?.toString('ascii')).toBe('%PDF-1.7 corsan');
    });
});

// ---------------------------------------------------------------------------
// Corsan Azure AD B2C OAuth2 Token Manager (corsanAuth)
// ---------------------------------------------------------------------------

describe('corsanAuth OAuth2 PKCE & refresh_token flow', () => {
    let tempDir;
    let tokenFile;

    beforeEach(() => {
        tempDir = makeTempDir('corsan-auth-test-');
        tokenFile = path.join(tempDir, 'corsan-oauth.json');
        corsanAuth.setTokenFilePath(tokenFile);
        corsanAuth.clearAuthStateForTests();
        process.env.CORSAN_CLIENT_ID = 'test-corsan-client-id';
        process.env.CORSAN_API_SCOPE = 'https://example.invalid/AguasAPI.ReadWrite';
        delete process.env.CORSAN_REFRESH_TOKEN;
    });

    afterEach(() => {
        globalThis.fetch = _originalFetch;
        corsanAuth.setTokenFilePath(null);
        delete process.env.CORSAN_CLIENT_ID;
        delete process.env.CORSAN_API_SCOPE;
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('validates pasted MSAL refresh_token (or JSON entry) and persists rolling token to disk', async () => {
        let capturedHeaders = null;
        let capturedBody = '';
        globalThis.fetch = mock(async (url, opts) => {
            expect(url).toBe(CORSAN_B2C_TOKEN_URL);
            capturedHeaders = opts.headers;
            capturedBody = opts.body;
            return jsonResponse({
                access_token: 'jwt-access-1',
                refresh_token: 'rotated-refresh-2',
                expires_in: 3600,
            });
        });

        const msalJson = JSON.stringify({
            credentialType: 'RefreshToken',
            secret: 'initial-msal-refresh-token-1234567890',
        });
        await corsanAuth.exchangeAuthorizationInput(msalJson);

        expect(capturedHeaders.Origin).toBe('https://cliente.corsan.com.br');
        expect(capturedBody).toContain('client_id=test-corsan-client-id');
        expect(capturedBody).toContain('grant_type=refresh_token');
        expect(capturedBody).toContain('initial-msal-refresh-token-1234567890');

        const status = await corsanAuth.getOAuthStatus();
        expect(status.connected).toBe(true);
        expect(await corsanAuth.getValidAccessToken()).toBe('jwt-access-1');

        const savedDisk = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
        expect(savedDisk.refresh_token).toBe('rotated-refresh-2');
    });

    test('creates PKCE authorize URL and exchanges pasted #code=... callback URL', async () => {
        const session = corsanAuth.createPkceAuthSession();
        expect(session.authUrl).toContain('code_challenge_method=S256');
        expect(session.authUrl).toContain(encodeURIComponent('https://cliente.corsan.com.br/validar-matricula'));

        let capturedBody = '';
        globalThis.fetch = mock(async (_url, opts) => {
            capturedBody = opts.body;
            return jsonResponse({
                access_token: 'pkce-access-token',
                refresh_token: 'pkce-refresh-token-abcdef1234567890',
                expires_in: 3600,
            });
        });

        await corsanAuth.exchangeAuthorizationInput(
            `https://cliente.corsan.com.br/validar-matricula#state=${session.state}&code=auth-code-xyz`
        );

        expect(capturedBody).toContain('grant_type=authorization_code');
        expect(capturedBody).toContain('code=auth-code-xyz');
        expect(capturedBody).toContain('code_verifier=');
        expect(await corsanAuth.getValidAccessToken()).toBe('pkce-access-token');
    });

    test('persists UI-supplied API config in .credentials and uses it without env vars', async () => {
        delete process.env.CORSAN_CLIENT_ID;
        delete process.env.CORSAN_API_SCOPE;
        delete process.env.CORSAN_APIM_SUBSCRIPTION_KEY;
        delete process.env.CORSAN_TENANT_ID;

        const status = await corsanAuth.saveOAuthConfig({
            clientId: 'ui-client-id',
            apiScope: 'https://example.invalid/UI.ReadWrite',
            apimSubscriptionKey: 'ui-apim-key',
            tenantId: 'ui-tenant-id',
        });

        expect(status.configReady).toBe(true);
        expect(status.configured.clientId).toBe(true);
        expect(corsanAuth.getCorsanClientId()).toBe('ui-client-id');
        expect(corsanAuth.getApimSubscriptionKey()).toBe('ui-apim-key');
        expect(corsanAuth.getInitialTenantId()).toBe('ui-tenant-id');
    });
});

// ---------------------------------------------------------------------------
// Authenticated Aegea / Corsan REST API Parser Flow
// ---------------------------------------------------------------------------

describe('corsanEmailParser authenticated API fetch & testConnector', () => {
    let tempDir;

    beforeEach(async () => {
        tempDir = makeTempDir('corsan-api-test-');
        corsanAuth.setTokenFilePath(path.join(tempDir, 'corsan-oauth.json'));
        corsanAuth.clearAuthStateForTests();
        clearSessionCache();
        setParsePDFBuffer(null);
        process.env.CORSAN_CLIENT_ID = 'test-corsan-client-id';
        process.env.CORSAN_API_SCOPE = 'https://example.invalid/AguasAPI.ReadWrite';
        process.env.CORSAN_APIM_SUBSCRIPTION_KEY = 'test-apim-subscription-key';
        process.env.CORSAN_TENANT_ID = 'test-initial-tenant-id';
        delete process.env.CORSAN_MATRICULA;

        // Seed valid OAuth token
        globalThis.fetch = mock(async () => jsonResponse({
            access_token: 'valid-bearer-jwt',
            refresh_token: 'seed-refresh-token-123456789012345',
            expires_in: 3600,
        }));
        await corsanAuth.exchangeAuthorizationInput('seed-refresh-token-123456789012345');
    });

    afterEach(() => {
        globalThis.fetch = _originalFetch;
        setParsePDFBuffer(null);
        clearSessionCache();
        corsanAuth.setTokenFilePath(null);
        delete process.env.CORSAN_CLIENT_ID;
        delete process.env.CORSAN_API_SCOPE;
        delete process.env.CORSAN_APIM_SUBSCRIPTION_KEY;
        delete process.env.CORSAN_TENANT_ID;
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('fetches open and paid invoices via Bearer token, downloads PDF, and deduplicates concurrent periods', async () => {
        const samplePdf = Buffer.from('%PDF-1.7 corsan-api-pdf');
        const calledPaths = [];

        globalThis.fetch = mock(async (rawUrl, opts) => {
            const u = new URL(rawUrl);
            calledPaths.push(u.pathname);
            expect(opts.headers['Ocp-Apim-Subscription-Key']).toBe('test-apim-subscription-key');

            if (u.pathname.endsWith('/publico/unidade')) {
                return jsonResponse({
                    content: [{
                        unidades: [{ dominio: 'corsan', tenantIDCorporativo: 'corsan-tenant-uuid' }],
                    }],
                });
            }

            expect(opts.headers.Authorization).toBe('Bearer valid-bearer-jwt');

            if (u.pathname.endsWith('/cliente/matriculas')) {
                return jsonResponse({
                    content: {
                        nomeCliente: 'Test User',
                        ligacoes: [{
                            numeroLigacao: '1234567',
                            numeroSequencialResponsavel: 42,
                            zonaLigacao: 3,
                            unidade: { tenantIDCorporativo: 'corsan-tenant-uuid', nomeConcessionaria: 'Corsan' },
                        }],
                    },
                });
            }

            expect(opts.headers['X-TenantID']).toBe('corsan-tenant-uuid');

            if (u.pathname.endsWith('/fatura/debito-totais/matricula')) {
                return jsonResponse({
                    content: {
                        debitos: [{
                            numeroAviso: 9001,
                            anoLancamento: 2026,
                            mesLancamento: 12,
                            zonaLigacao: 3,
                            referencia: '12/2026',
                            dataVencimento: '2026-12-15',
                            valorFatura: 104.5,
                            statusFatura: 'Em Aberto',
                            codigoPIX: '00020126580014BR.GOV.BCB.PIX0136pix-dez-2026-key-12345678905204000053039865802BR',
                            codigoBarrasDigitavel: '826000000010 045000000000 000000000000 000000000000',
                        }],
                    },
                });
            }

            if (u.pathname.includes('/fatura/historico-faturas/1234567/42/TODAS')) {
                return jsonResponse({
                    content: {
                        totalElements: 2,
                        content: [
                            {
                                numeroAviso: 9001,
                                anoLancamento: 2026,
                                referencia: '12/2026',
                                dataVencimento: '15/12/2026',
                                valorFatura: 104.5,
                                statusFatura: 'Em Aberto',
                            },
                            {
                                numeroAviso: 8990,
                                anoLancamento: 2026,
                                referencia: '11/2026',
                                dataVencimento: '15/11/2026',
                                valorFatura: 82.97,
                                statusFatura: 'Paga',
                            },
                        ],
                    },
                });
            }

            if (u.pathname.endsWith('/fatura/segunda-via/download') || u.pathname.endsWith('/fatura/quitada/download')) {
                return jsonResponse({
                    content: {
                        bytes: samplePdf.toString('base64'),
                        nome: 'fatura_corsan.pdf',
                    },
                });
            }

            return jsonResponse({}, 404);
        });

        setParsePDFBuffer(() => Promise.resolve(PDF_FIXTURE_AEGEA_LAYOUT));

        const [novRes, decRes] = await Promise.all([
            corsanFetch('oauth@corsan.com.br', 'Corsan', { month: 10, year: 2026 }),
            corsanFetch('oauth@corsan.com.br', 'Corsan', { month: 11, year: 2026 }),
        ]);

        // Only 1 /cliente/matriculas lookup shared across both concurrent periods!
        expect(calledPaths.filter(p => p.endsWith('/cliente/matriculas'))).toHaveLength(1);

        // November 2026 (paid bill downloaded from /fatura/quitada/download)
        expect(novRes).toHaveLength(1);
        expect(novRes[0].value).toBe(82.97);
        expect(novRes[0].referencePeriod).toBe('11/2026');
        expect(novRes[0].paid).toBe(true);
        expect(novRes[0].attachmentFilename).toMatch(/^corsan_fatura_.*\.pdf$/);
        expect(calledPaths.some(p => p.endsWith('/fatura/quitada/download'))).toBe(true);

        // December 2026 (open bill downloaded from /fatura/segunda-via/download)
        expect(decRes).toHaveLength(1);
        expect(decRes[0].value).toBe(104.5);
        expect(decRes[0].referencePeriod).toBe('12/2026');
        expect(decRes[0].paid).toBe(false);
        expect(decRes[0].pixCode).toContain('000201');
        expect(decRes[0].barcode).toContain('826000000010');
        expect(calledPaths.some(p => p.endsWith('/fatura/segunda-via/download'))).toBe(true);
    });

    test('testConnector returns latest invoice and matrícula summary', async () => {
        globalThis.fetch = mock(async (rawUrl) => {
            const u = new URL(rawUrl);
            if (u.pathname.endsWith('/publico/unidade')) return jsonResponse({ content: [] });
            if (u.pathname.endsWith('/cliente/matriculas')) {
                return jsonResponse({
                    content: {
                        ligacoes: [{
                            numeroLigacao: '1234567',
                            numeroSequencialResponsavel: 1,
                            zonaLigacao: 0,
                            unidade: { tenantIDCorporativo: 'tenant-1' },
                        }],
                    },
                });
            }
            if (u.pathname.endsWith('/fatura/debito-totais/matricula')) {
                return jsonResponse({ content: { debitos: [] } });
            }
            if (u.pathname.includes('/fatura/historico-faturas/')) {
                return jsonResponse({
                    content: {
                        content: [{
                            numeroAviso: 777,
                            anoLancamento: 2026,
                            referencia: '11/2026',
                            dataVencimento: '20/11/2026',
                            valorFatura: 79.1,
                            statusFatura: 'Paga',
                        }],
                    },
                });
            }
            return jsonResponse({}, 404);
        });

        const res = await testConnector({ matricula: '1234567' });
        expect(res.success).toBe(true);
        expect(res.message).toContain('1234567');
        expect(res.parsed.value).toBe(79.1);
        expect(res.parsed.paid).toBe(true);

        const matriculas = await fetchLinkedMatriculas('valid-bearer-jwt');
        expect(matriculas).toHaveLength(1);
        expect(matriculas[0].numeroLigacao).toBe('1234567');
    });
});
