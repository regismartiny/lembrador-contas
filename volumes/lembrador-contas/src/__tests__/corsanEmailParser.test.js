import { mock, describe, test, expect, beforeEach, afterEach, afterAll } from 'bun:test';
import { JSDOM } from 'jsdom';

// ---------------------------------------------------------------------------
// JSDOM-backed mock Puppeteer page simulating https://cliente.corsan.com.br
// ---------------------------------------------------------------------------
let _portalScenario = null;
let _openedPagesCount = 0;
let _closedPagesCount = 0;
let _lastSubmittedCpf = '';
let _lastSubmittedMatricula = '';
let _lastSelectedContactText = '';
let _lastSubmittedPin = '';

function makeJwt(payloadObj) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    return `${header}.${payload}.fakesig`;
}

function defaultScenario() {
    return {
        expectedOtp: '482910',
        skipContatoStep: false,
        noDebtsToast: false,
        errorToast: '',
        rejectFirstCachedTokenWith401: false,
        cards: [
            {
                referenceLabel: 'Novembro/2026',
                valueText: 'R$ 82,97',
                vencimentoText: 'Vencimento: 30/11/2026',
                pixText: '00020126580014BR.GOV.BCB.PIX0136corsan-pix-key-12345678905204000053039865802BR',
                pdfResponseMode: 'aegea-json', // 'aegea-json' | 'raw-pdf' | 'fail'
                pdfBuffer: Buffer.from('%PDF-1.4 corsan mock pdf'),
            },
        ],
        onOtpTriggered: null,
    };
}

function createMockPortalPage() {
    _openedPagesCount++;
    const responseListeners = [];
    const initScripts = [];
    const storageMap = new Map();
    let dom = null;

    const emitResponse = (fakeResp) => {
        for (const fn of responseListeners) {
            Promise.resolve(fn(fakeResp)).catch(() => {});
        }
    };

    const renderSegundaViaCards = (doc, cards) => {
        if (!cards || cards.length === 0) {
            doc.body.innerHTML = '<div><p>Você não possui débitos em aberto.</p></div>';
            return;
        }
        doc.body.innerHTML = cards.map((card, idx) => `
            <app-card-fatura-em-aberto data-id="app-card-fatura-em-aberto" data-idx="${idx}">
                <div class="checkbox-month">${card.referenceLabel || ''}</div>
                <p class="conteudo__valor__devedor">${card.valueText || ''}</p>
                <div class="conteudo__consumo_vencimento">${card.vencimentoText || ''}</div>
                <div class="sessao-pix">${card.pixText || ''}</div>
                <button id="botao-fatura-aberta-segunda-via" type="button">EMITIR 2ª VIA</button>
            </app-card-fatura-em-aberto>
        `).join('');

        Array.from(doc.querySelectorAll('#botao-fatura-aberta-segunda-via')).forEach((btn, idx) => {
            btn.addEventListener('click', () => {
                const cardCfg = cards[idx];
                if (!cardCfg || cardCfg.pdfResponseMode === 'fail') return;

                setTimeout(() => {
                    if (cardCfg.pdfResponseMode === 'raw-pdf') {
                        emitResponse({
                            url: () => 'https://api.aegea.com.br/external/agencia-virtual/app/v1/publico/debito-deslogado/v2/segunda-via/download',
                            status: () => 200,
                            headers: () => ({ 'content-type': 'application/pdf' }),
                            buffer: () => Promise.resolve(cardCfg.pdfBuffer || Buffer.from('%PDF-1.4 raw')),
                        });
                    } else {
                        const jsonBody = JSON.stringify({
                            content: { bytes: (cardCfg.pdfBuffer || Buffer.from('%PDF-1.4 json')).toString('base64') },
                        });
                        emitResponse({
                            url: () => 'https://api.aegea.com.br/external/agencia-virtual/app/v1/publico/debito-deslogado/v2/segunda-via/download',
                            status: () => 200,
                            headers: () => ({ 'content-type': 'application/json' }),
                            buffer: () => Promise.resolve(Buffer.from(jsonBody, 'utf8')),
                        });
                    }
                }, 5);
            });
        });
    };

    const navigateToSegundaVia = (doc, win, scenario) => {
        win.history.pushState({}, '', '/entrar/segunda-via-rapida');
        renderSegundaViaCards(doc, scenario.cards);
        setTimeout(() => {
            emitResponse({
                url: () => 'https://api.aegea.com.br/external/agencia-virtual/app/v1/publico/debito-deslogado/v2/debito-totais-deslogado',
                status: () => 200,
                headers: () => ({ 'content-type': 'application/json' }),
                buffer: () => Promise.resolve(Buffer.from(JSON.stringify({ content: { debitos: [] } }), 'utf8')),
            });
        }, 5);
    };

    const renderPinStep = (doc, win, scenario, cpfDigits) => {
        doc.body.innerHTML = `
            <div class="formulario-pin">
                <h2 class="formulario-pin__title">Insira o código de verificação</h2>
                <form class="formulario-pin__sessao-codigo__caixas">
                    <input type="text" formcontrolname="pin1" class="formulario-pin__sessao-codigo__input" />
                    <input type="text" formcontrolname="pin2" class="formulario-pin__sessao-codigo__input" />
                    <input type="text" formcontrolname="pin3" class="formulario-pin__sessao-codigo__input" />
                    <input type="text" formcontrolname="pin4" class="formulario-pin__sessao-codigo__input" />
                    <input type="text" formcontrolname="pin5" class="formulario-pin__sessao-codigo__input" />
                    <input type="text" formcontrolname="pin6" class="formulario-pin__sessao-codigo__input" />
                </form>
                <div class="formulario-pin__botoes">
                    <button id="botao-escolher-contato-fechar" type="button">FECHAR</button>
                    <button id="botao-escolher-contato-confirmar" type="button">CONFIRMAR</button>
                </div>
            </div>
        `;
        doc.querySelector('#botao-escolher-contato-confirmar').addEventListener('click', () => {
            const entered = [1, 2, 3, 4, 5, 6]
                .map(i => doc.querySelector(`input[formcontrolname="pin${i}"]`)?.value || '')
                .join('');
            _lastSubmittedPin = entered;
            if (entered !== scenario.expectedOtp) {
                const toast = doc.createElement('div');
                toast.className = 'p-toast-detail';
                toast.textContent = 'Código inválido ou expirado.';
                doc.body.appendChild(toast);
                return;
            }
            const freshToken = makeJwt({
                exp: Math.floor(Date.now() / 1000) + 3600,
                external_id: cpfDigits,
            });
            win.localStorage.setItem('tokenSegundaViaRapida', freshToken);
            navigateToSegundaVia(doc, win, scenario);
        });
    };

    const renderContatoStep = (doc, win, scenario, cpfDigits) => {
        doc.body.innerHTML = `
            <div class="formulario-contato">
                <h2 class="formulario-contato__title">Por segurança, vamos enviar um código de verificação.</h2>
                <div class="formulario-contato__radio">
                    <app-radio-button data-contact="sms">
                        <label><input type="radio" name="contato" value="sms" /> (51) 9****-1234</label>
                    </app-radio-button>
                    <app-radio-button data-contact="email">
                        <label><input type="radio" name="contato" value="email" /> r***@gmail.com</label>
                    </app-radio-button>
                </div>
                <div class="formulario-contato__botoes">
                    <button id="botao-escolher-contato-confirmar" type="button" disabled>CONFIRMAR</button>
                </div>
            </div>
        `;
        const confirmBtn = doc.querySelector('#botao-escolher-contato-confirmar');
        Array.from(doc.querySelectorAll('app-radio-button')).forEach(option => {
            option.addEventListener('click', () => {
                _lastSelectedContactText = (option.textContent || '').trim();
                confirmBtn.disabled = false;
            });
        });
        confirmBtn.addEventListener('click', () => {
            if (typeof scenario.onOtpTriggered === 'function') {
                scenario.onOtpTriggered();
            }
            renderPinStep(doc, win, scenario, cpfDigits);
        });
    };

    const setupLoginDom = (url) => {
        if (dom) dom.window.close();
        dom = new JSDOM(`<!DOCTYPE html><html><body>
            <div class="aviso-cookies">
                <button class="aviso-cookies__btn-rejeitar" type="button">REJEITAR COOKIES</button>
            </div>
            <form novalidate>
                <input type="text" formcontrolname="cpf_cnpj" placeholder="CPF/CNPJ" />
                <input type="text" formcontrolname="matricula" placeholder="Matrícula" />
                <button class="botao-consulta" type="button" disabled>CONSULTAR DÉBITOS</button>
            </form>
        </body></html>`, { url });

        const { window: win } = dom;
        const { document: doc } = win;

        // Provide localStorage shim backed by storageMap
        Object.defineProperty(win, 'localStorage', {
            value: {
                getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
                setItem: (k, v) => storageMap.set(k, String(v)),
                removeItem: (k) => storageMap.delete(k),
                clear: () => storageMap.clear(),
            },
            configurable: true,
        });

        // Execute evaluateOnNewDocument scripts
        for (const { fn, args } of initScripts) {
            const prevLocal = globalThis.localStorage;
            globalThis.localStorage = win.localStorage;
            try {
                fn(...args);
            } finally {
                globalThis.localStorage = prevLocal;
            }
        }

        const cpfInput = doc.querySelector('input[formcontrolname="cpf_cnpj"]');
        const matInput = doc.querySelector('input[formcontrolname="matricula"]');
        const consultaBtn = doc.querySelector('button.botao-consulta');

        const syncDisabled = () => {
            consultaBtn.disabled = !(cpfInput.value.trim() && matInput.value.trim());
        };
        cpfInput.addEventListener('input', syncDisabled);
        matInput.addEventListener('input', syncDisabled);

        doc.querySelector('.aviso-cookies__btn-rejeitar')?.addEventListener('click', (e) => {
            e.target.closest('.aviso-cookies')?.remove();
        });

        consultaBtn.addEventListener('click', () => {
            const scenario = _portalScenario;
            const cpfDigits = cpfInput.value.replace(/\D/g, '');
            const matDigits = matInput.value.replace(/\D/g, '');
            _lastSubmittedCpf = cpfDigits;
            _lastSubmittedMatricula = matDigits;

            if (scenario.noDebtsToast) {
                const toast = doc.createElement('div');
                toast.className = 'p-toast-detail';
                toast.textContent = 'Imóvel não possui débitos em aberto.';
                doc.body.appendChild(toast);
                return;
            }
            if (scenario.errorToast) {
                const modal = doc.createElement('p-dynamicdialog');
                modal.innerHTML = `
                    <app-header-erro><div class="header__icone-texto"><span>Atenção</span></div></app-header-erro>
                    <app-modal-erro><p>${scenario.errorToast}</p></app-modal-erro>
                `;
                doc.body.appendChild(modal);
                return;
            }

            const existingToken = win.localStorage.getItem('tokenSegundaViaRapida');
            if (existingToken) {
                if (scenario.rejectFirstCachedTokenWith401) {
                    scenario.rejectFirstCachedTokenWith401 = false;
                    emitResponse({
                        url: () => 'https://api.aegea.com.br/external/agencia-virtual/app/v1/publico/debito-deslogado/v2/debito-totais-deslogado',
                        status: () => 401,
                        headers: () => ({ 'content-type': 'application/json' }),
                        buffer: () => Promise.resolve(Buffer.from('{}', 'utf8')),
                    });
                    return;
                }
                navigateToSegundaVia(doc, win, scenario);
                return;
            }

            if (scenario.skipContatoStep) {
                if (typeof scenario.onOtpTriggered === 'function') scenario.onOtpTriggered();
                renderPinStep(doc, win, scenario, cpfDigits);
            } else {
                renderContatoStep(doc, win, scenario, cpfDigits);
            }
        });
    };

    const runInDom = async (fn, ...args) => {
        const win = dom.window;
        const prevDoc = globalThis.document;
        const prevLoc = globalThis.location;
        const prevStorage = globalThis.localStorage;
        const prevHtmlInput = globalThis.HTMLInputElement;
        const prevEvent = globalThis.Event;

        globalThis.document = win.document;
        globalThis.location = win.location;
        globalThis.localStorage = win.localStorage;
        globalThis.HTMLInputElement = win.HTMLInputElement;
        globalThis.Event = win.Event;
        try {
            return await fn(...args);
        } finally {
            globalThis.document = prevDoc;
            globalThis.location = prevLoc;
            globalThis.localStorage = prevStorage;
            globalThis.HTMLInputElement = prevHtmlInput;
            globalThis.Event = prevEvent;
        }
    };

    return {
        close: mock(async () => {
            _closedPagesCount++;
            if (dom) {
                dom.window.close();
                dom = null;
            }
        }),
        setUserAgent: mock(() => Promise.resolve()),
        setRequestInterception: mock(() => Promise.resolve()),
        evaluateOnNewDocument: mock((fn, ...args) => {
            initScripts.push({ fn, args });
            return Promise.resolve();
        }),
        on: mock((event, handler) => {
            if (event === 'response') responseListeners.push(handler);
        }),
        goto: mock(async (url) => {
            setupLoginDom(url);
            return { status: () => 200 };
        }),
        waitForSelector: mock(async (selector) => {
            const el = dom?.window?.document?.querySelector(selector);
            if (!el) throw new Error(`Selector not found: ${selector}`);
            return el;
        }),
        waitForFunction: mock(async (fn) => {
            await runInDom(fn);
        }),
        focus: mock(async () => {}),
        click: mock(async (selector) => {
            await runInDom((sel) => {
                const el = globalThis.document.querySelector(sel);
                if (!el) throw new Error(`Click target not found: ${sel}`);
                el.click();
            }, selector);
        }),
        type: mock(async (selector, text) => {
            await runInDom((sel, val) => {
                const el = globalThis.document.querySelector(sel);
                if (!el) throw new Error(`Type target not found: ${sel}`);
                el.value = (el.value || '') + val;
                el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
                el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
            }, selector, text);
        }),
        evaluate: mock((fn, ...args) => runInDom(fn, ...args)),
    };
}

mock.module('puppeteer', () => ({
    default: {
        launch: mock(() => Promise.resolve({
            connected: true,
            close: mock(() => Promise.resolve()),
            newPage: mock(() => Promise.resolve(createMockPortalPage())),
        })),
    },
}));

// Mock emailUtils (keep all methods intact for cross-file bun test runs)
const mockGetRecentMessages = mock(() => Promise.resolve([]));
const mockGetLastMessage = mock(() => Promise.resolve(null));
const mockGetMessagesByDateInterval = mock(() => Promise.resolve(null));

mock.module('../util/emailUtils.js', () => ({
    default: {
        getRecentMessages: mockGetRecentMessages,
        getLastMessage: mockGetLastMessage,
        getMessagesByDateInterval: mockGetMessagesByDateInterval,
    },
}));

afterAll(() => {
    mock.restore();
});

const encodeBodyData = (text) => Buffer.from(text, 'utf8').toString('base64');

import {
    fetch as corsanFetch,
    testConnector,
    extractVerificationCode,
    extractVerificationCodeFromMessage,
    extractPDFBufferFromApiBody,
    extractTotalFromPDF,
    extractDueDateFromPDF,
    extractReferencePeriodFromPDF,
    extractPaymentCodesFromPDF,
    isValidCorsanSessionToken,
    isAllowedPortalUrl,
    setParsePDFBuffer,
    setOtpPollConfig,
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

const PDF_FIXTURE_WITH_TOTAL = makePDFData([
    [1, 10, 'CORSAN'],
    [1, 20, 'Vencimento'],
    [5, 20, '15/03/2024'],
    [1, 30, 'TOTAL (R$)'],
    [5, 30, '95,00'],
]);

const PDF_FIXTURE_INLINE_TOTAL = makePDFData([
    [1, 10, 'CORSAN'],
    [1, 20, 'Vencimento'],
    [5, 20, '10/05/2024'],
    [1, 30, 'TOTAL (R$) 150,75'],
]);

const PDF_FIXTURE_NO_TOTAL = makePDFData([
    [1, 10, 'CORSAN'],
]);

const PDF_FIXTURE_NO_VENCIMENTO = makePDFData([
    [1, 10, 'CORSAN'],
    [1, 30, 'TOTAL (R$)'],
    [5, 30, '50,00'],
]);

const PDF_FIXTURE_AEGEA_LAYOUT = makePDFData([
    [504, 755.92, 'TOTAL A PAGAR'],
    [505, 741.54, 'R$ 82,97'],
    [504, 755.92, 'VENCIMENTO'],
    [505, 704.54, '30/11/2026'],
    [327, 755.92, 'REFERÊNCIA'],
    [326, 741.54, '11/2026'],
]);

function makeOtpEmailMessage(id, html, internalDateMs = Date.now()) {
    return {
        id,
        internalDate: String(internalDateMs),
        payload: {
            mimeType: 'multipart/alternative',
            parts: [
                { mimeType: 'text/html', body: { data: encodeBodyData(html) } },
            ],
        },
    };
}

// ---------------------------------------------------------------------------
// Security & URL / JWT helpers
// ---------------------------------------------------------------------------
describe('corsanEmailParser security & token helpers', () => {
    test('allows public HTTPS portal, Firebase, and reCAPTCHA hosts while blocking unsafe or analytics URLs', () => {
        expect(isAllowedPortalUrl('https://cliente.corsan.com.br/entrar')).toBe(true);
        expect(isAllowedPortalUrl('https://api.aegea.com.br/external/agencia-virtual/app/v1/publico/cliente/contatos')).toBe(true);
        expect(isAllowedPortalUrl('https://firebaseinstallations.googleapis.com/v1/projects/agenciavirtual-433c9/installations')).toBe(true);
        expect(isAllowedPortalUrl('https://www.google.com/recaptcha/api.js')).toBe(true);
        expect(isAllowedPortalUrl('https://www.gstatic.com/recaptcha/releases/v1/recaptcha__pt_br.js')).toBe(true);

        expect(isAllowedPortalUrl('http://cliente.corsan.com.br/entrar')).toBe(false);
        expect(isAllowedPortalUrl('https://cliente.corsan.com.br:8443/entrar')).toBe(false);
        expect(isAllowedPortalUrl('https://www.googletagmanager.com/gtm.js')).toBe(false);
        expect(isAllowedPortalUrl('https://aegea.my.site.com/chat')).toBe(false);
        expect(isAllowedPortalUrl('https://127.0.0.1/entrar')).toBe(false);
        expect(isAllowedPortalUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    });

    test('validates JWT expiration and CPF external_id for tokenSegundaViaRapida', () => {
        const validToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + 600, external_id: '12345678901' });
        const expiredToken = makeJwt({ exp: Math.floor(Date.now() / 1000) - 10, external_id: '12345678901' });
        const otherCpfToken = makeJwt({ exp: Math.floor(Date.now() / 1000) + 600, external_id: '99999999999' });

        expect(isValidCorsanSessionToken(validToken, '12345678901')).toBe(true);
        expect(isValidCorsanSessionToken(expiredToken, '12345678901')).toBe(false);
        expect(isValidCorsanSessionToken(otherCpfToken, '12345678901')).toBe(false);
        expect(isValidCorsanSessionToken('not-a-jwt', '12345678901')).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// OTP Verification Code Extraction
// ---------------------------------------------------------------------------
describe('corsanEmailParser verification code extraction', () => {
    test('ignores CSS hex colors and extracts 6-digit code from HTML email', () => {
        const msg = makeOtpEmailMessage(
            'msg-otp-1',
            `<html><head><style>body { color: #123456; background: #654321; }</style></head>
             <body><p>Olá! Seu código de verificação para acesso à Agência Virtual é <strong>482910</strong>.</p></body></html>`
        );
        expect(extractVerificationCodeFromMessage(msg)).toBe('482910');
    });

    test('extracts spaced 6-digit code rendered in separate HTML boxes', () => {
        const msg = makeOtpEmailMessage(
            'msg-otp-2',
            '<html><body><p>Digite o código abaixo:</p><table><tr><td>7</td><td>1</td><td>9</td><td>0</td><td>3</td><td>4</td></tr></table></body></html>'
        );
        expect(extractVerificationCodeFromMessage(msg)).toBe('719034');
    });

    test('extracts code from text/plain payload and skips matrícula numbers', () => {
        const plainMsg = {
            id: 'msg-plain',
            payload: {
                mimeType: 'text/plain',
                body: { data: encodeBodyData('Matrícula 654321 - Código de segurança: 908172') },
            },
        };
        expect(extractVerificationCodeFromMessage(plainMsg, { ignoreNumbers: ['654321'] })).toBe('908172');
        expect(extractVerificationCode('Seu código: #998877 ou 334455', { ignoreNumbers: [] })).toBe('334455');
    });
});

// ---------------------------------------------------------------------------
// PDF Extraction Helpers
// ---------------------------------------------------------------------------
describe('corsanEmailParser PDF field extractors', () => {
    test('extracts total value from separate, inline, thousands-separated, and Aegea layouts', () => {
        expect(extractTotalFromPDF(PDF_FIXTURE_WITH_TOTAL)).toBe(95);
        expect(extractTotalFromPDF(PDF_FIXTURE_INLINE_TOTAL)).toBe(150.75);
        expect(extractTotalFromPDF(PDF_FIXTURE_AEGEA_LAYOUT)).toBe(82.97);
        expect(extractTotalFromPDF(makePDFData([[1, 10, 'TOTAL A PAGAR'], [5, 10, 'R$ 1.234,56']]))).toBe(1234.56);
        expect(extractTotalFromPDF(makePDFData([[1, 10, 'TOTAL (R$) 95.00']]))).toBe(95);
        expect(() => extractTotalFromPDF(PDF_FIXTURE_NO_TOTAL)).toThrow('TOTAL (R$) not found');
    });

    test('ignores subtotal labels when extracting total', () => {
        const pdfData = makePDFData([
            [1, 10, 'SUBTOTAL A PAGAR 12,00'],
            [1, 20, 'TOTAL A PAGAR 82,97'],
        ]);
        expect(extractTotalFromPDF(pdfData)).toBe(82.97);
    });

    test('extracts due date and reference period across formats', () => {
        const due = extractDueDateFromPDF(PDF_FIXTURE_AEGEA_LAYOUT);
        expect(due).toBeInstanceOf(Date);
        expect(due.getDate()).toBe(30);
        expect(due.getMonth()).toBe(10);
        expect(due.getFullYear()).toBe(2026);
        expect(extractDueDateFromPDF(PDF_FIXTURE_NO_VENCIMENTO)).toBeNull();

        expect(extractReferencePeriodFromPDF(PDF_FIXTURE_AEGEA_LAYOUT)).toBe('11/2026');
        expect(extractReferencePeriodFromPDF(makePDFData([[1, 10, 'REFERÊNCIA'], [5, 10, 'Setembro/2026']]))).toBe('09/2026');
        expect(extractReferencePeriodFromPDF(makePDFData([[1, 10, 'REFERÊNCIA: Abr/2026']]))).toBe('04/2026');
    });

    test('decodes PDF buffers from raw binary and Aegea JSON envelopes', () => {
        const raw = Buffer.from('%PDF-1.7 sample');
        expect(extractPDFBufferFromApiBody(raw)?.toString('ascii')).toBe('%PDF-1.7 sample');

        const jsonBytes = JSON.stringify({ content: { bytes: raw.toString('base64') } });
        expect(extractPDFBufferFromApiBody(jsonBytes)?.toString('ascii')).toBe('%PDF-1.7 sample');

        const legacyJson = JSON.stringify({ dados: { arquivo: raw.toString('base64') } });
        expect(extractPDFBufferFromApiBody(legacyJson)?.toString('ascii')).toBe('%PDF-1.7 sample');

        const pixSample = '00020126580014BR.GOV.BCB.PIX0136chave-pix-corsan-123456789012345204000053039865802BR';
        const codes = extractPaymentCodesFromPDF(makePDFData([[1, 1, pixSample]]));
        expect(codes.pixCode).toBe(pixSample);
    });
});

// ---------------------------------------------------------------------------
// Portal Automation Integration (Login -> Contact -> OTP -> Segunda Via PDF)
// ---------------------------------------------------------------------------
describe('corsanEmailParser.fetch & testConnector (Portal + 2FA)', () => {
    const nov2026 = { month: 10, year: 2026 };
    const dec2026 = { month: 11, year: 2026 };

    beforeEach(() => {
        clearSessionCache();
        setParsePDFBuffer(null);
        setOtpPollConfig({
            initialDelayMs: 0,
            pollIntervalMs: 10,
            timeoutMs: 300,
            stepPollIntervalMs: 5,
            stepTimeoutMs: 1500,
            pdfTimeoutMs: 1000,
        });
        mockGetRecentMessages.mockReset();
        mockGetLastMessage.mockReset();
        mockGetRecentMessages.mockImplementation(() => Promise.resolve([]));
        _portalScenario = defaultScenario();
        _openedPagesCount = 0;
        _closedPagesCount = 0;
        _lastSubmittedCpf = '';
        _lastSubmittedMatricula = '';
        _lastSelectedContactText = '';
        _lastSubmittedPin = '';
        delete process.env.CORSAN_CPF;
        delete process.env.CORSAN_MATRICULA;
    });

    afterEach(() => {
        setParsePDFBuffer(null);
        setOtpPollConfig(null);
        clearSessionCache();
        delete process.env.CORSAN_CPF;
        delete process.env.CORSAN_MATRICULA;
    });

    test('logs in with CPF + matrícula, selects email contact, enters Gmail OTP, and parses downloaded PDF', async () => {
        const staleMsg = makeOtpEmailMessage(
            'old-otp-msg',
            '<p>Código antigo: 111111</p>',
            Date.now() - 120_000
        );
        let inbox = [staleMsg];
        mockGetRecentMessages.mockImplementation(() => Promise.resolve([...inbox]));

        _portalScenario.expectedOtp = '482910';
        _portalScenario.onOtpTriggered = () => {
            inbox = [
                makeOtpEmailMessage('fresh-otp-msg', '<p>Seu código de verificação Corsan é <b>482910</b></p>', Date.now()),
                staleMsg,
            ];
        };
        setParsePDFBuffer(() => Promise.resolve(PDF_FIXTURE_AEGEA_LAYOUT));

        const result = await corsanFetch('naoresponda@corsan.com.br', 'Código de verificação', nov2026, {
            cpf: '123.456.789-01',
            matricula: '654321',
        });

        expect(result).toHaveLength(1);
        expect(result[0].value).toBe(82.97);
        expect(result[0].referencePeriod).toBe('11/2026');
        expect(result[0].dueDate).toBeInstanceOf(Date);
        expect(result[0].dueDate.getDate()).toBe(30);
        expect(result[0].attachmentFilename).toMatch(/^corsan_fatura_.*\.pdf$/);
        expect(result[0].pixCode).toContain('000201');
        expect(_lastSubmittedCpf).toBe('12345678901');
        expect(_lastSubmittedMatricula).toBe('654321');
        expect(_lastSelectedContactText).toContain('@gmail.com');
        expect(_lastSubmittedPin).toBe('482910');
        expect(_closedPagesCount).toBe(1);
    });

    test('reuses cached tokenSegundaViaRapida on subsequent sync without requesting a new OTP email', async () => {
        let otpCount = 0;
        let inbox = [];
        mockGetRecentMessages.mockImplementation(() => Promise.resolve([...inbox]));
        _portalScenario.onOtpTriggered = () => {
            otpCount++;
            inbox = [makeOtpEmailMessage(`otp-${otpCount}`, '<p>Código: 482910</p>', Date.now())];
        };
        setParsePDFBuffer(() => Promise.resolve(PDF_FIXTURE_AEGEA_LAYOUT));

        // First call performs full OTP login and caches JWT
        const first = await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026, {
            cpf: '12345678901',
            matricula: '654321',
            bypassSnapshotCache: true,
        });
        expect(first).toHaveLength(1);
        expect(otpCount).toBe(1);

        // Second call with bypassSnapshotCache uses cached JWT and skips OTP
        const second = await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026, {
            cpf: '12345678901',
            matricula: '654321',
            bypassSnapshotCache: true,
        });
        expect(second).toHaveLength(1);
        expect(otpCount).toBe(1);
        expect(_openedPagesCount).toBe(2);
        expect(_closedPagesCount).toBe(2);
    });

    test('recovers automatically with fresh OTP if cached JWT is rejected with HTTP 401', async () => {
        let otpCount = 0;
        let inbox = [];
        mockGetRecentMessages.mockImplementation(() => Promise.resolve([...inbox]));
        _portalScenario.onOtpTriggered = () => {
            otpCount++;
            inbox = [makeOtpEmailMessage(`otp-${otpCount}`, '<p>Código: 482910</p>', Date.now())];
        };
        setParsePDFBuffer(() => Promise.resolve(PDF_FIXTURE_AEGEA_LAYOUT));

        await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026, {
            cpf: '12345678901',
            matricula: '654321',
            bypassSnapshotCache: true,
        });
        expect(otpCount).toBe(1);

        // Next run rejects cached token once with 401 -> parser clears token and retries with OTP
        _portalScenario.rejectFirstCachedTokenWith401 = true;
        const retried = await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026, {
            cpf: '12345678901',
            matricula: '654321',
            bypassSnapshotCache: true,
        });
        expect(retried).toHaveLength(1);
        expect(otpCount).toBe(2);
    });

    test('deduplicates concurrent multi-period sync calls into a single browser session', async () => {
        let inbox = [];
        mockGetRecentMessages.mockImplementation(() => Promise.resolve([...inbox]));
        _portalScenario.onOtpTriggered = () => {
            inbox = [makeOtpEmailMessage('otp-concurrent', '<p>Código: 482910</p>', Date.now())];
        };
        setParsePDFBuffer(() => Promise.resolve(PDF_FIXTURE_AEGEA_LAYOUT));

        const [novRes, decRes] = await Promise.all([
            corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026, { cpf: '12345678901', matricula: '654321' }),
            corsanFetch('naoresponda@corsan.com.br', 'Código', dec2026, { cpf: '12345678901', matricula: '654321' }),
        ]);

        expect(_openedPagesCount).toBe(1);
        expect(novRes).toHaveLength(1);
        expect(novRes[0].referencePeriod).toBe('11/2026');
        expect(decRes).toEqual([]);
    });

    test('falls back to CORSAN_CPF / CORSAN_MATRICULA env vars and card metadata when PDF download fails', async () => {
        process.env.CORSAN_CPF = '12345678901';
        process.env.CORSAN_MATRICULA = '654321';
        _portalScenario.skipContatoStep = true;
        _portalScenario.cards[0].pdfResponseMode = 'fail';
        setOtpPollConfig({ pdfTimeoutMs: 40 });

        let inbox = [];
        mockGetRecentMessages.mockImplementation(() => Promise.resolve([...inbox]));
        _portalScenario.onOtpTriggered = () => {
            inbox = [makeOtpEmailMessage('otp-env', '<p>Código: 482910</p>', Date.now())];
        };

        const res = await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026);
        expect(res).toHaveLength(1);
        expect(res[0].value).toBe(82.97);
        expect(res[0].referencePeriod).toBe('11/2026');
        expect(res[0].attachmentFilename).toBe('');
        expect(_closedPagesCount).toBe(1);
    });

    test('returns empty array when credentials are missing or when portal has no open debts', async () => {
        const missingCreds = await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026);
        expect(missingCreds).toEqual([]);
        expect(_openedPagesCount).toBe(0);

        _portalScenario.noDebtsToast = true;
        const noDebts = await corsanFetch('naoresponda@corsan.com.br', 'Código', nov2026, {
            cpf: '12345678901',
            matricula: '654321',
        });
        expect(noDebts).toEqual([]);
        expect(_closedPagesCount).toBe(1);
    });

    test('testConnector reports clear status on zero open debts and throws when credentials are missing', async () => {
        await expect(testConnector({ address: 'a@b.com', subject: 'Código' })).rejects.toThrow('CPF e a Matrícula');

        _portalScenario.noDebtsToast = true;
        const okEmpty = await testConnector({
            address: 'naoresponda@corsan.com.br',
            subject: 'Código',
            cpf: '12345678901',
            matricula: '654321',
        });
        expect(okEmpty.success).toBe(true);
        expect(okEmpty.parsed).toEqual([]);
        expect(okEmpty.message).toContain('concluído com sucesso');

        _portalScenario.noDebtsToast = false;
        _portalScenario.errorToast = 'CPF/CNPJ não vinculado à matrícula informada.';
        await expect(testConnector({
            address: 'naoresponda@corsan.com.br',
            subject: 'Código',
            cpf: '12345678901',
            matricula: '654321',
        })).rejects.toThrow('CPF/CNPJ não vinculado à matrícula informada.');
    });
});
