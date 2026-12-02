import emailUtils from '../util/emailUtils.js';
import base64Util from '../util/base64Util.js';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import path from 'path';
import logger from '../util/logger.js';
import { validateExternalApiUrl } from '../util/urlValidator.js';
import { findHTMLPart, parseBrazilianCurrency } from './parserHelpers.js';

const DOWNLOADS_DIR = path.join(process.cwd(), 'downloads');
const SESSION_CACHE_FILE = path.join(DOWNLOADS_DIR, '.corsan_session_tokens.json');
const SESSION_TOKEN_STORAGE_KEY = 'tokenSegundaViaRapida';
const CORSAN_LOGIN_URL = 'https://cliente.corsan.com.br/entrar';
const CORSAN_SEGUNDA_VIA_ROUTE = '/entrar/segunda-via-rapida';

const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BLOCKED_THIRD_PARTY_HOSTS = new Set([
    'www.googletagmanager.com',
    'www.clarity.ms',
    'aegea.my.site.com',
    'aegea.my.salesforce-scrt.com',
]);
const BLOCKED_RESOURCE_TYPES = new Set(['media']);
const DOWNLOADS_RETENTION_DAYS = parseInt(process.env.DOWNLOADS_RETENTION_DAYS || '7', 10);
const BROWSER_IDLE_TIMEOUT_MS = parseInt(process.env.PUPPETEER_IDLE_TIMEOUT_MS || '60000', 10);
const SNAPSHOT_TTL_MS = 30_000;

const MONTH_MAP = {
    jan: '01', janv: '01', janeiro: '01',
    fev: '02', feb: '02', fevereiro: '02',
    mar: '03', marzo: '03', 'março': '03', marco: '03',
    abr: '04', avr: '04', abril: '04',
    mai: '05', mayo: '05', maio: '05',
    jun: '06', junio: '06', junho: '06',
    jul: '07', julio: '07', julho: '07',
    ago: '08', agos: '08', agosto: '08',
    set: '09', sept: '09', setembro: '09',
    out: '10', outubro: '10',
    nov: '11', noviembre: '11', novembro: '11',
    dez: '12', dec: '12', diciembre: '12', dezembro: '12',
};

// Configurable OTP polling timings (overridable in unit tests)
let _otpPollConfig = {
    initialDelayMs: 2000,
    pollIntervalMs: 4000,
    timeoutMs: 90000,
    stepPollIntervalMs: 400,
    stepTimeoutMs: 25000,
    pdfTimeoutMs: 25000,
};

function setOtpPollConfig(overrides = null) {
    if (!overrides) {
        _otpPollConfig = {
            initialDelayMs: 2000,
            pollIntervalMs: 4000,
            timeoutMs: 90000,
            stepPollIntervalMs: 400,
            stepTimeoutMs: 25000,
            pdfTimeoutMs: 25000,
        };
    } else {
        _otpPollConfig = { ..._otpPollConfig, ...overrides };
    }
}

// Lazy-loaded heavy modules
let _puppeteerPromise = null;
let _pdfjsPromise = null;

async function loadPuppeteer() {
    if (!_puppeteerPromise) {
        _puppeteerPromise = import('puppeteer').then(mod => mod.default || mod);
    }
    return _puppeteerPromise;
}

async function loadPdfjs() {
    if (!_pdfjsPromise) {
        _pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
    }
    return _pdfjsPromise;
}

// Reusable Puppeteer browser instance with idle auto-shutdown
let _browser = null;
let _browserLaunchPromise = null;
let _browserIdleTimer = null;
let _activePages = 0;

function clearIdleTimer() {
    if (_browserIdleTimer) {
        clearTimeout(_browserIdleTimer);
        _browserIdleTimer = null;
    }
}

function scheduleIdleClose() {
    clearIdleTimer();
    if (_activePages > 0 || !_browser || BROWSER_IDLE_TIMEOUT_MS <= 0) return;
    _browserIdleTimer = setTimeout(() => {
        if (_activePages === 0 && _browser) {
            logger.debug('Closing idle Puppeteer browser to reclaim memory');
            closeBrowser();
        }
    }, BROWSER_IDLE_TIMEOUT_MS);
    _browserIdleTimer.unref?.();
}

function isBrowserAlive(browser) {
    if (!browser) return false;
    if (typeof browser.connected === 'boolean') return browser.connected;
    const proc = typeof browser.process === 'function' ? browser.process() : browser.process;
    return Boolean(proc && proc.exitCode === null);
}

async function getBrowser() {
    clearIdleTimer();
    if (isBrowserAlive(_browser)) {
        return _browser;
    }
    if (_browser) {
        closeBrowser();
    }
    if (!_browserLaunchPromise) {
        _browserLaunchPromise = (async () => {
            const puppeteer = await loadPuppeteer();
            const browser = await puppeteer.launch({
                headless: true,
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-gpu',
                    '--disable-extensions',
                    '--disable-background-networking',
                    '--disable-default-apps',
                    '--disable-sync',
                    '--metrics-recording-only',
                    '--no-first-run',
                ],
            });
            _browser = browser;
            return browser;
        })().finally(() => {
            _browserLaunchPromise = null;
        });
    }
    return _browserLaunchPromise;
}

function closeBrowser() {
    clearIdleTimer();
    if (_browser) {
        const toClose = _browser;
        _browser = null;
        toClose.close().catch(() => {});
    }
}

process.on('exit', closeBrowser);
process.on('SIGTERM', closeBrowser);
process.on('SIGINT', closeBrowser);

// Non-blocking cleanup of old downloads (skips hidden dotfiles like token cache)
async function cleanupDownloads() {
    try {
        const files = await fs.promises.readdir(DOWNLOADS_DIR);
        const now = Date.now();
        const maxAge = DOWNLOADS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        for (const file of files) {
            if (file.startsWith('.')) continue;
            const filePath = path.join(DOWNLOADS_DIR, file);
            try {
                const stat = await fs.promises.stat(filePath);
                if (now - stat.mtimeMs > maxAge) {
                    await fs.promises.unlink(filePath);
                    logger.debug({ file }, 'Removed old download');
                }
            } catch {
                // ignore individual file errors
            }
        }
    } catch (e) {
        if (e?.code !== 'ENOENT') {
            logger.warn({ err: e }, 'Failed to clean up downloads directory');
        }
    }
}

cleanupDownloads();

// Allow tests to inject a custom PDF parser
let _parsePDFBufferFn = null;

function setParsePDFBuffer(fn) {
    _parsePDFBufferFn = fn;
}

// Session JWT cache & concurrent sync deduplication
const _tokenCache = new Map();
let _diskTokenCacheLoaded = false;
const _inflightPortalLoads = new Map();
const _recentSnapshots = new Map();

async function ensureDiskTokensLoaded() {
    if (_diskTokenCacheLoaded) return;
    _diskTokenCacheLoaded = true;
    try {
        const raw = await fs.promises.readFile(SESSION_CACHE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
                if (typeof v === 'string' && v) _tokenCache.set(k, v);
            }
        }
    } catch {
        // Cache file does not exist yet or is unreadable
    }
}

async function persistDiskTokens() {
    try {
        await fs.promises.mkdir(DOWNLOADS_DIR, { recursive: true });
        const serialized = JSON.stringify(Object.fromEntries(_tokenCache.entries()));
        await fs.promises.writeFile(SESSION_CACHE_FILE, serialized, { mode: 0o600 });
    } catch (err) {
        logger.debug({ err }, 'Could not persist Corsan session token cache');
    }
}

function isValidCorsanSessionToken(token, cpfDigits) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    try {
        const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
        const payload = JSON.parse(payloadJson);
        if (!payload || typeof payload !== 'object') return false;
        if (typeof payload.exp === 'number' && Date.now() + 60_000 >= payload.exp * 1000) {
            return false;
        }
        if (payload.external_id) {
            const tokenDoc = String(payload.external_id).replace(/\D/g, '');
            if (tokenDoc && cpfDigits && tokenDoc !== cpfDigits) return false;
        }
        return true;
    } catch {
        return false;
    }
}

async function getCachedSessionToken(accountKey, cpfDigits) {
    await ensureDiskTokensLoaded();
    const token = _tokenCache.get(accountKey);
    if (!isValidCorsanSessionToken(token, cpfDigits)) {
        if (token) _tokenCache.delete(accountKey);
        return null;
    }
    return token;
}

async function saveCachedSessionToken(accountKey, cpfDigits, token) {
    if (!isValidCorsanSessionToken(token, cpfDigits)) return;
    _tokenCache.set(accountKey, token);
    await persistDiskTokens();
}

async function clearCachedSessionToken(accountKey) {
    if (_tokenCache.has(accountKey)) {
        _tokenCache.delete(accountKey);
        await persistDiskTokens();
    }
}

function clearSessionCache() {
    _tokenCache.clear();
    _inflightPortalLoads.clear();
    _recentSnapshots.clear();
    _diskTokenCacheLoaded = true;
}

function resolveCredentials(options = {}) {
    const rawCpf = options?.cpf || process.env.CORSAN_CPF || '';
    const rawMatricula = options?.matricula || process.env.CORSAN_MATRICULA || '';
    const cpfDigits = String(rawCpf).replace(/\D/g, '');
    const matriculaDigits = String(rawMatricula).replace(/\D/g, '');
    return { cpfDigits, matriculaDigits };
}

function isAllowedPortalUrl(value) {
    try {
        const parsedUrl = new URL(value);
        if (
            parsedUrl.protocol !== 'https:' ||
            parsedUrl.port ||
            parsedUrl.username ||
            parsedUrl.password ||
            BLOCKED_THIRD_PARTY_HOSTS.has(parsedUrl.hostname)
        ) {
            return false;
        }
        return validateExternalApiUrl(value).valid;
    } catch {
        return false;
    }
}

function sleep(ms) {
    if (ms <= 0) return Promise.resolve();
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Entry points: fetch & testConnector
// ---------------------------------------------------------------------------

async function fetch(address, subject, period, options = {}) {
    const { cpfDigits, matriculaDigits } = resolveCredentials(options);
    if (!cpfDigits || !matriculaDigits) {
        logger.error('CORSAN CPF and matrícula are required (configure on connector or CORSAN_CPF / CORSAN_MATRICULA)');
        return [];
    }

    try {
        const invoices = await getOpenInvoicesShared({
            cpfDigits,
            matriculaDigits,
            address,
            subject,
            bypassSnapshotCache: Boolean(options?.bypassSnapshotCache),
        });
        if (!invoices || invoices.length === 0) {
            return [];
        }

        const matched = findInvoiceForPeriod(invoices, period);
        return matched ? [matched] : [];
    } catch (err) {
        logger.error({ err }, 'Failed to fetch CORSAN invoice from web portal');
        return [];
    }
}

async function testConnector(email = {}) {
    const { cpfDigits, matriculaDigits } = resolveCredentials({
        cpf: email.cpf,
        matricula: email.matricula,
    });
    if (!cpfDigits || !matriculaDigits) {
        throw new Error('Informe o CPF e a Matrícula no conector da Corsan (ou nas variáveis CORSAN_CPF e CORSAN_MATRICULA).');
    }

    const invoices = await getOpenInvoicesShared({
        cpfDigits,
        matriculaDigits,
        address: email.address,
        subject: email.subject,
        bypassSnapshotCache: true,
    });

    if (!invoices || invoices.length === 0) {
        return {
            success: true,
            parsed: [],
            message: 'Login na Agência Virtual Corsan concluído com sucesso (nenhuma fatura em aberto encontrada).',
        };
    }

    return {
        success: true,
        parsed: invoices.length === 1 ? invoices[0] : invoices,
    };
}

function findInvoiceForPeriod(invoices, period) {
    if (!period || typeof period.month !== 'number' || typeof period.year !== 'number') {
        return invoices[0] || null;
    }
    const targetRef = `${String(period.month + 1).padStart(2, '0')}/${period.year}`;

    const exactRef = invoices.find(inv => inv.referencePeriod === targetRef);
    if (exactRef) return exactRef;

    const fallbackDue = invoices.find(inv =>
        !inv.referencePeriod &&
        inv.dueDate instanceof Date &&
        !Number.isNaN(inv.dueDate.getTime()) &&
        inv.dueDate.getMonth() === period.month &&
        inv.dueDate.getFullYear() === period.year
    );
    return fallbackDue || null;
}

async function getOpenInvoicesShared({ cpfDigits, matriculaDigits, address, subject, bypassSnapshotCache = false }) {
    const accountKey = `${cpfDigits}:${matriculaDigits}`;

    if (!bypassSnapshotCache) {
        const snap = _recentSnapshots.get(accountKey);
        if (snap && Date.now() - snap.timestamp < SNAPSHOT_TTL_MS) {
            return snap.invoices;
        }
    }

    if (_inflightPortalLoads.has(accountKey)) {
        return _inflightPortalLoads.get(accountKey);
    }

    const loadPromise = (async () => {
        const cachedToken = await getCachedSessionToken(accountKey, cpfDigits);
        let result;
        try {
            result = await loadOpenInvoicesFromPortal({
                accountKey,
                cpfDigits,
                matriculaDigits,
                address,
                subject,
                cachedToken,
            });
        } catch (err) {
            if (cachedToken && err?.retryWithoutCachedToken) {
                logger.info('Cached Corsan session token was rejected; retrying with fresh OTP verification');
                await clearCachedSessionToken(accountKey);
                result = await loadOpenInvoicesFromPortal({
                    accountKey,
                    cpfDigits,
                    matriculaDigits,
                    address,
                    subject,
                    cachedToken: null,
                });
            } else {
                throw err;
            }
        }
        _recentSnapshots.set(accountKey, { timestamp: Date.now(), invoices: result });
        return result;
    })().finally(() => {
        _inflightPortalLoads.delete(accountKey);
    });

    _inflightPortalLoads.set(accountKey, loadPromise);
    return loadPromise;
}

// ---------------------------------------------------------------------------
// Puppeteer Portal Automation (Login -> Contact -> OTP -> Segunda Via PDF)
// ---------------------------------------------------------------------------

async function loadOpenInvoicesFromPortal({ accountKey, cpfDigits, matriculaDigits, address, subject, cachedToken }) {
    let page = null;
    _activePages++;

    try {
        const browser = await getBrowser();
        page = await browser.newPage();

        if (typeof page.setViewport === 'function') {
            await page.setViewport({ width: 1280, height: 1024 }).catch(() => {});
        }

        await page.setRequestInterception(true);
        page.on('request', request => {
            const resourceType = typeof request.resourceType === 'function' ? request.resourceType() : '';
            const reqUrl = request.url();
            const allowed = isAllowedPortalUrl(reqUrl) && !BLOCKED_RESOURCE_TYPES.has(resourceType);
            if (!allowed && resourceType !== 'media') {
                logger.debug({ url: reqUrl, resourceType }, 'Aborted third-party or unsafe request');
            }
            const action = allowed ? request.continue() : request.abort();
            action.catch(err => {
                logger.debug({ err }, 'Request interception handler settled after navigation');
            });
        });

        await page.setUserAgent(BROWSER_USER_AGENT);

        if (cachedToken && typeof page.evaluateOnNewDocument === 'function') {
            await page.evaluateOnNewDocument((storageKey, tokenValue) => {
                try {
                    globalThis.localStorage?.setItem(storageKey, tokenValue);
                } catch {
                    // ignore storage errors
                }
            }, SESSION_TOKEN_STORAGE_KEY, cachedToken);
        }

        const debitosPayloads = [];
        let authRejectedOnDebitos = false;
        let portalApiError = null;
        let lastAegeaApiCall = null;
        let pendingPdfWaiter = null;

        page.on('response', async (response) => {
            try {
                const status = response.status();
                const responseUrl = response.url() || '';
                const headers = response.headers?.() || {};
                const contentType = (headers['content-type'] || '').toLowerCase();

                if (responseUrl.includes('api.aegea.com.br')) {
                    let pathname = responseUrl;
                    try {
                        pathname = new URL(responseUrl).pathname;
                    } catch {
                        // keep raw url
                    }
                    lastAegeaApiCall = { pathname, status };
                    logger.info({ pathname, status }, 'CORSAN Aegea API response received');

                    const isAuthFlowEndpoint =
                        pathname.includes('/cliente/contatos') ||
                        pathname.includes('/cliente/contato/enviar-codigo') ||
                        pathname.includes('/cliente/contato/validar-codigo') ||
                        pathname.includes('/debito-totais-deslogado');

                    if (isAuthFlowEndpoint && status >= 400 && !(pathname.includes('/debito-totais-deslogado') && cachedToken && (status === 401 || status === 403))) {
                        let detail = `HTTP ${status} em ${pathname}`;
                        try {
                            const buf = await response.buffer();
                            const errJson = JSON.parse(buf.toString('utf8'));
                            const parts = [errJson?.error, errJson?.description, errJson?.message].filter(Boolean);
                            if (parts.length > 0) detail = parts.join(': ');
                        } catch {
                            // keep HTTP status fallback
                        }
                        portalApiError = { status, pathname, message: detail };
                    }
                }

                if (responseUrl.includes('debito-totais-deslogado')) {
                    if (status === 401 || status === 403) {
                        authRejectedOnDebitos = true;
                        return;
                    }
                    if (status >= 200 && status < 300) {
                        try {
                            const buf = await response.buffer();
                            const json = JSON.parse(buf.toString('utf8'));
                            debitosPayloads.push(json);
                        } catch {
                            // ignore non-JSON body
                        }
                    }
                }

                if (pendingPdfWaiter && status >= 200 && status < 400) {
                    const isPdfEndpoint =
                        contentType.includes('application/pdf') ||
                        responseUrl.includes('/segunda-via/download') ||
                        responseUrl.includes('/fatura-eletronica/download') ||
                        responseUrl.includes('/guia-pagamento');

                    if (!isPdfEndpoint && !responseUrl.endsWith('.pdf')) return;

                    try {
                        const buffer = await response.buffer();
                        if (buffer.length > 5 && buffer.toString('ascii', 0, 5).startsWith('%PDF')) {
                            const waiter = pendingPdfWaiter;
                            pendingPdfWaiter = null;
                            waiter.resolve(buffer);
                            return;
                        }
                        const decoded = extractPDFBufferFromApiBody(buffer);
                        if (decoded) {
                            const waiter = pendingPdfWaiter;
                            pendingPdfWaiter = null;
                            waiter.resolve(decoded);
                        }
                    } catch (err) {
                        logger.debug({ err }, 'Could not inspect potential PDF response buffer');
                    }
                }
            } catch (err) {
                logger.debug({ err }, 'Portal response listener error');
            }
        });

        await page.goto(CORSAN_LOGIN_URL, { waitUntil: 'networkidle2', timeout: 30000 });

        // Dismiss cookie banner if present so it does not cover inputs/buttons
        await dismissCookieBanner(page);

        // Snapshot existing OTP message IDs BEFORE submitting credentials
        let knownMessageIds = await snapshotRecentMessageIds(address, subject);
        let otpRequestedAtMs = Date.now();
        portalApiError = null;

        // Fill CPF/CNPJ and Matrícula on the "2ª via rápida de fatura" form
        await fillCredentialsAndSubmit(page, cpfDigits, matriculaDigits);

        const getNetState = () => ({
            authRejectedOnDebitos,
            hasDebitosPayload: debitosPayloads.length > 0,
            portalApiError,
            lastAegeaApiCall,
        });

        let state = await waitForPortalState(page, getNetState);

        if (state.kind === 'auth_rejected') {
            const err = new Error('Sessão anterior expirada no portal da Corsan.');
            err.retryWithoutCachedToken = true;
            throw err;
        }

        if (state.kind === 'no_debts') {
            logger.info('CORSAN portal reported no open debts for matrícula');
            return [];
        }

        if (state.kind === 'error') {
            throw new Error(state.message || 'Portal da Corsan recusou a consulta de débitos.');
        }

        if (state.kind === 'contato') {
            logger.info('Selecting email contact option on CORSAN portal');
            knownMessageIds = await snapshotRecentMessageIds(address, subject);
            otpRequestedAtMs = Date.now();
            portalApiError = null;
            await selectEmailContactAndConfirm(page);

            state = await waitForPortalState(page, getNetState, { expectPinOrDebitos: true });

            if (state.kind === 'error') {
                throw new Error(state.message || 'Falha ao solicitar envio do código de verificação da Corsan.');
            }
        }

        if (state.kind === 'pin') {
            logger.info('Waiting for CORSAN verification code email in Gmail');
            const otpCode = await waitForVerificationCode(address, subject, {
                afterMs: otpRequestedAtMs,
                excludeIds: knownMessageIds,
                ignoreNumbers: [matriculaDigits, cpfDigits],
            });

            logger.info('Submitting 6-digit verification code to CORSAN portal');
            portalApiError = null;
            await submitPinCode(page, otpCode);

            state = await waitForPortalState(page, getNetState, { expectDebitosOnly: true });

            if (state.kind === 'error') {
                throw new Error(state.message || 'Código de verificação rejeitado pelo portal da Corsan.');
            }
            if (state.kind === 'no_debts') {
                await captureAndSaveSessionToken(page, accountKey, cpfDigits);
                return [];
            }
        }

        await captureAndSaveSessionToken(page, accountKey, cpfDigits);

        // Give Angular a moment to render invoice cards once on /entrar/segunda-via-rapida
        await waitForInvoiceCardsOrEmptyState(page, () => debitosPayloads);

        const cardsMeta = await readInvoiceCardsMetadata(page);
        const apiDebtsMeta = extractDebtsMetadataFromApiPayloads(debitosPayloads);

        if (cardsMeta.length === 0) {
            logger.info({ apiDebtCount: apiDebtsMeta.length }, 'No open CORSAN invoice cards rendered on portal');
            return apiDebtsMeta.filter(d => Number.isFinite(d.value) && d.value > 0);
        }

        const parsedInvoices = [];
        for (let idx = 0; idx < cardsMeta.length; idx++) {
            const cardMeta = mergeInvoiceMetadata(cardsMeta[idx], apiDebtsMeta[idx]);
            let pdfResult = null;

            if (cardMeta.hasDownloadButton) {
                try {
                    const pdfBuffer = await clickCardDownloadAndWaitForPdf(page, idx, waiter => {
                        pendingPdfWaiter = waiter;
                    });
                    if (pdfBuffer) {
                        const persisted = await persistPDFBuffer(pdfBuffer);
                        const pdfData = await (_parsePDFBufferFn || parsePDFBuffer)(persisted.buffer);
                        pdfResult = extractInvoiceFieldsFromPDF(pdfData, persisted.filename);
                    }
                } catch (err) {
                    logger.warn({ err, cardIndex: idx }, 'Failed to download/parse PDF for CORSAN card; using card metadata fallback');
                } finally {
                    pendingPdfWaiter = null;
                    await dismissModalIfOpen(page);
                }
            }

            const combined = finalizeInvoiceRecord(pdfResult, cardMeta);
            if (combined) {
                parsedInvoices.push(combined);
            }
        }

        logger.info({ invoiceCount: parsedInvoices.length }, 'CORSAN portal invoices extracted');
        return parsedInvoices;
    } finally {
        if (page) {
            await page.close().catch(() => {});
        }
        _activePages = Math.max(0, _activePages - 1);
        scheduleIdleClose();
    }
}

async function dismissCookieBanner(page) {
    try {
        await page.evaluate(() => {
            /* eslint-disable no-undef */
            const btn = document.querySelector('button.aviso-cookies__btn-rejeitar, button.aviso-cookies__btn-aceitar');
            if (btn) btn.click();
            document.querySelector('.aviso-cookies')?.remove?.();
            /* eslint-enable no-undef */
        });
    } catch {
        // ignore if absent
    }
}

async function fillCredentialsAndSubmit(page, cpfDigits, matriculaDigits) {
    const cpfSelector = 'input[formcontrolname="cpf_cnpj"]';
    const matriculaSelector = 'input[formcontrolname="matricula"]';

    if (typeof page.waitForSelector === 'function') {
        await page.waitForSelector(cpfSelector, { timeout: 15000 });
        await page.waitForSelector(matriculaSelector, { timeout: 15000 });
    }

    // Wait briefly for Google reCAPTCHA v3 client (if loaded on the real page) so execute() does not queue indefinitely
    if (typeof page.waitForFunction === 'function') {
        await page.waitForFunction(
            () => {
                // eslint-disable-next-line no-undef
                const scripts = document.querySelectorAll('script[src*="recaptcha"]');
                return scripts.length === 0 || typeof globalThis.grecaptcha?.execute === 'function';
            },
            { timeout: 5000 }
        ).catch(() => {});
    }

    if (typeof page.focus === 'function') {
        await page.focus(cpfSelector).catch(() => {});
    }
    if (typeof page.type === 'function') {
        await page.type(cpfSelector, cpfDigits);
    }

    if (typeof page.focus === 'function') {
        await page.focus(matriculaSelector).catch(() => {});
    }
    if (typeof page.type === 'function') {
        await page.type(matriculaSelector, matriculaDigits);
    }

    // Normalize values and trigger Angular Reactive Forms input + blur events
    await page.evaluate((cpfVal, matVal) => {
        /* eslint-disable no-undef */
        const ensureInput = (sel, val) => {
            const el = document.querySelector(sel);
            if (!el) return;
            const currentDigits = (el.value || '').replace(/\D/g, '');
            if (currentDigits !== val) {
                const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
                if (setter) setter.call(el, val);
                else el.value = val;
            }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
        };
        ensureInput('input[formcontrolname="cpf_cnpj"]', cpfVal);
        ensureInput('input[formcontrolname="matricula"]', matVal);
        /* eslint-enable no-undef */
    }, cpfDigits, matriculaDigits);

    await sleep(100);

    const submitCheck = await page.evaluate(() => {
        /* eslint-disable no-undef */
        const fieldErr = (document.querySelector('.campos__mensagem-erro, p-message')?.textContent || '').trim();
        const btn = document.querySelector('button.botao-consulta');
        if (!btn) {
            return { ok: false, reason: 'Botão CONSULTAR DÉBITOS não encontrado na página da Corsan.' };
        }
        if (btn.disabled) {
            return {
                ok: false,
                reason: fieldErr || 'Formulário da Corsan inválido (verifique se o CPF/CNPJ e a Matrícula estão corretos).',
            };
        }

        btn.scrollIntoView?.({ block: 'center' });
        btn.click();
        return { ok: true };
        /* eslint-enable no-undef */
    });

    if (!submitCheck?.ok) {
        throw new Error(submitCheck?.reason || 'Não foi possível enviar o formulário da Corsan.');
    }
}

function classifyPortalMessage(rawText) {
    const text = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const lower = text.toLowerCase();
    if (
        lower.includes('não possui débito') ||
        lower.includes('nao possui debito') ||
        lower.includes('nenhum débito') ||
        lower.includes('nenhum debito') ||
        lower.includes('nenhuma fatura em aberto') ||
        lower.includes('sem débitos') ||
        lower.includes('sem debitos') ||
        lower.includes('nada consta')
    ) {
        return { kind: 'no_debts', message: text };
    }
    return { kind: 'error', message: text };
}

async function waitForPortalState(page, getNetworkFlags, opts = {}) {
    const deadline = Date.now() + _otpPollConfig.stepTimeoutMs;
    let lastDiagnostics = null;

    while (Date.now() < deadline) {
        const net = getNetworkFlags();
        if (net.authRejectedOnDebitos) {
            return { kind: 'auth_rejected' };
        }
        if (net.portalApiError) {
            return classifyPortalMessage(net.portalApiError.message);
        }

        const domState = await page.evaluate((segundaViaRoute) => {
            /* eslint-disable no-undef */
            const pathname = globalThis.location?.pathname || '';
            const hasSegundaViaCards = Boolean(
                document.querySelector(
                    'app-card-fatura-em-aberto, card-fatura-atrasada, [data-id="app-card-fatura-em-aberto"], [data-id="app-card-fatura-atrasada"]'
                )
            );
            if (pathname.includes(segundaViaRoute) || hasSegundaViaCards) {
                return { kind: 'segunda_via' };
            }

            // PrimeNG DynamicDialog error modals (app-modal-erro & app-modal-notificacao)
            const modalErroTitle = (document.querySelector('app-header-erro .header__icone-texto span')?.textContent || '').trim();
            const modalErroDetail = (document.querySelector('app-modal-erro p')?.textContent || '').trim();
            if (modalErroTitle || modalErroDetail) {
                return {
                    kind: 'portal_message',
                    message: [modalErroTitle, modalErroDetail].filter(Boolean).join(': '),
                };
            }

            const modalNotifTitle = (document.querySelector('app-modal-notificacao .content-modal__titulo')?.textContent || '').trim();
            const modalNotifDesc = (document.querySelector('app-modal-notificacao .content-modal__descricao')?.textContent || '').trim();
            if (modalNotifTitle || modalNotifDesc) {
                return {
                    kind: 'portal_message',
                    message: [modalNotifTitle, modalNotifDesc].filter(Boolean).join(': '),
                };
            }

            const genericDialog = document.querySelector('p-dynamicdialog .p-dialog-content, .p-dialog .p-dialog-content');
            const genericDialogText = (genericDialog?.textContent || '').trim();
            if (genericDialogText) {
                return { kind: 'portal_message', message: genericDialogText };
            }

            const pinInput = document.querySelector('div.formulario-pin input[formcontrolname="pin1"], input[formcontrolname="pin1"]');
            if (pinInput) {
                return { kind: 'pin' };
            }

            const contatoContainer = document.querySelector('div.formulario-contato');
            if (contatoContainer) {
                return { kind: 'contato' };
            }

            const toastEl = document.querySelector('.p-toast-message, .p-toast-detail, .mensagem-erro, .campos__mensagem-erro, [role="alert"]');
            const toastText = (toastEl?.textContent || '').trim();
            if (toastText) {
                return { kind: 'portal_message', message: toastText };
            }

            const recaptchaChallenge = document.querySelector('iframe[src*="recaptcha/api2/bframe"]');
            if (recaptchaChallenge) {
                const rect = recaptchaChallenge.getBoundingClientRect?.();
                if (rect && rect.width > 100 && rect.height > 100) {
                    return {
                        kind: 'error',
                        message: 'O portal da Corsan solicitou um desafio CAPTCHA interativo.',
                    };
                }
            }

            const btn = document.querySelector('button.botao-consulta');
            return {
                kind: 'pending',
                diagnostics: {
                    pathname,
                    btnDisabled: btn ? Boolean(btn.disabled) : null,
                    hasGrecaptcha: typeof globalThis.grecaptcha?.execute === 'function',
                },
            };
            /* eslint-enable no-undef */
        }, CORSAN_SEGUNDA_VIA_ROUTE);

        if (domState?.kind === 'pending') {
            lastDiagnostics = { ...domState.diagnostics, lastApi: net.lastAegeaApiCall };
        } else if (domState?.kind === 'portal_message') {
            return classifyPortalMessage(domState.message);
        } else if (domState) {
            if (opts.expectPinOrDebitos && domState.kind === 'contato') {
                // still transitioning from contato -> pin
            } else if (opts.expectDebitosOnly && (domState.kind === 'pin' || domState.kind === 'contato')) {
                // still transitioning from pin -> segunda_via
            } else {
                return domState;
            }
        }

        if (net.hasDebitosPayload) {
            return { kind: 'segunda_via' };
        }

        await sleep(_otpPollConfig.stepPollIntervalMs);
    }

    const diagSuffix = lastDiagnostics
        ? ` [rota=${lastDiagnostics.pathname}, grecaptcha=${lastDiagnostics.hasGrecaptcha}, api=${lastDiagnostics.lastApi ? `${lastDiagnostics.lastApi.pathname}:${lastDiagnostics.lastApi.status}` : 'nenhuma'}]`
        : '';
    throw new Error(`Tempo esgotado aguardando resposta da Agência Virtual Corsan.${diagSuffix}`);
}

async function selectEmailContactAndConfirm(page) {
    // Handle radio options (<= 4 contacts) or dropdown (> 4 contacts)
    const selectedViaRadio = await page.evaluate(() => {
        /* eslint-disable no-undef */
        const container = document.querySelector('div.formulario-contato');
        if (!container) return { handled: false, needsDropdown: false };

        const dropdown = container.querySelector('div.formulario-contato__select app-select, div.formulario-contato__select .p-dropdown');
        if (dropdown) {
            dropdown.click();
            return { handled: false, needsDropdown: true };
        }

        const candidates = Array.from(
            container.querySelectorAll('app-radio-button, .formulario-contato__radio label, .p-radiobutton')
        );
        const emailCandidate =
            candidates.find(el => {
                const t = (el.textContent || '').toLowerCase();
                return t.includes('@') || t.includes('e-mail') || t.includes('email');
            }) || candidates[0];

        if (emailCandidate) {
            const innerTarget =
                emailCandidate.querySelector?.('input[type="radio"], .p-radiobutton-box, label') || emailCandidate;
            innerTarget.click();
            emailCandidate.click?.();
            return { handled: true, needsDropdown: false };
        }
        return { handled: false, needsDropdown: false };
        /* eslint-enable no-undef */
    });

    if (selectedViaRadio?.needsDropdown) {
        await sleep(300);
        await page.evaluate(() => {
            /* eslint-disable no-undef */
            const options = Array.from(document.querySelectorAll('.p-dropdown-item, li[role="option"]'));
            const emailOption =
                options.find(el => {
                    const t = (el.textContent || '').toLowerCase();
                    return t.includes('@') || t.includes('e-mail') || t.includes('email');
                }) || options[0];
            emailOption?.click();
            /* eslint-enable no-undef */
        });
    }

    if (typeof page.waitForFunction === 'function') {
        await page.waitForFunction(
            () => {
                // eslint-disable-next-line no-undef
                const btn = document.querySelector('div.formulario-contato #botao-escolher-contato-confirmar, #botao-escolher-contato-confirmar');
                return Boolean(btn && !btn.disabled);
            },
            { timeout: 5000 }
        ).catch(() => {});
    }

    await page.evaluate(() => {
        // eslint-disable-next-line no-undef
        const btn = document.querySelector('div.formulario-contato #botao-escolher-contato-confirmar, #botao-escolher-contato-confirmar');
        btn?.scrollIntoView?.({ block: 'center' });
        btn?.click();
    });
}

async function submitPinCode(page, code) {
    const digits = String(code).replace(/\D/g, '');
    if (digits.length !== 6) {
        throw new Error('Código de verificação inválido (esperados 6 dígitos).');
    }

    for (let i = 1; i <= 6; i++) {
        const selector = `input[formcontrolname="pin${i}"]`;
        const digit = digits[i - 1];
        if (typeof page.focus === 'function') {
            await page.focus(selector).catch(() => {});
        }
        if (typeof page.type === 'function') {
            await page.type(selector, digit);
        }
    }

    // Guarantee each FormControl pin1..pin6 holds its exact single digit
    await page.evaluate((pinDigits) => {
        /* eslint-disable no-undef */
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        for (let i = 1; i <= 6; i++) {
            const el = document.querySelector(`input[formcontrolname="pin${i}"]`);
            if (!el) continue;
            const expected = pinDigits[i - 1];
            if (el.value !== expected) {
                if (setter) setter.call(el, expected);
                else el.value = expected;
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
            }
            el.dispatchEvent(new Event('blur', { bubbles: true }));
        }
        /* eslint-enable no-undef */
    }, digits);

    if (typeof page.waitForFunction === 'function') {
        await page.waitForFunction(
            () => {
                // eslint-disable-next-line no-undef
                const btn = document.querySelector('div.formulario-pin #botao-escolher-contato-confirmar, #botao-escolher-contato-confirmar');
                return Boolean(btn && !btn.disabled);
            },
            { timeout: 5000 }
        ).catch(() => {});
    }

    await page.evaluate(() => {
        // eslint-disable-next-line no-undef
        const btn = document.querySelector('div.formulario-pin #botao-escolher-contato-confirmar, #botao-escolher-contato-confirmar');
        btn?.scrollIntoView?.({ block: 'center' });
        btn?.click();
    });
}

async function captureAndSaveSessionToken(page, accountKey, cpfDigits) {
    try {
        const token = await page.evaluate((storageKey) => {
            try {
                return globalThis.localStorage?.getItem(storageKey) || null;
            } catch {
                return null;
            }
        }, SESSION_TOKEN_STORAGE_KEY);
        if (token) {
            await saveCachedSessionToken(accountKey, cpfDigits, token);
        }
    } catch {
        // ignore if navigation happened concurrently
    }
}

async function waitForInvoiceCardsOrEmptyState(page, getDebitosPayloads) {
    const deadline = Date.now() + Math.min(_otpPollConfig.stepTimeoutMs, 12000);
    while (Date.now() < deadline) {
        const hasCardsOrEmpty = await page.evaluate(() => {
            /* eslint-disable no-undef */
            const cards = document.querySelectorAll(
                'app-card-fatura-em-aberto, card-fatura-atrasada, [data-id="app-card-fatura-em-aberto"], [data-id="app-card-fatura-atrasada"]'
            );
            if (cards.length > 0) return { done: true, cardCount: cards.length };
            const bodyText = (document.body?.textContent || '').toLowerCase();
            if (
                bodyText.includes('não possui débito') ||
                bodyText.includes('nao possui debito') ||
                bodyText.includes('nenhum débito') ||
                bodyText.includes('sem débitos') ||
                bodyText.includes('tudo em dia')
            ) {
                return { done: true, cardCount: 0 };
            }
            return { done: false, cardCount: 0 };
            /* eslint-enable no-undef */
        });

        if (hasCardsOrEmpty?.done) return;

        const payloads = getDebitosPayloads();
        if (payloads.length > 0) {
            const extracted = extractDebtsMetadataFromApiPayloads(payloads);
            if (extracted.length === 0) return;
        }

        await sleep(_otpPollConfig.stepPollIntervalMs);
    }
}

async function readInvoiceCardsMetadata(page) {
    const rawCards = await page.evaluate(() => {
        /* eslint-disable no-undef */
        const nodes = Array.from(
            document.querySelectorAll(
                'app-card-fatura-em-aberto, card-fatura-atrasada, [data-id="app-card-fatura-em-aberto"], [data-id="app-card-fatura-atrasada"]'
            )
        );
        return nodes.map(card => {
            const valueText = (card.querySelector('p.conteudo__valor__devedor')?.textContent || '').trim();
            const headerText = (
                card.querySelector('div.checkbox-month, #sub-titulo-padrao-fatura-atrasada')?.textContent || ''
            ).trim();
            const vencText = (card.querySelector('div.conteudo__consumo_vencimento')?.textContent || '').trim();
            const pixText = (card.querySelector('.sessao-pix')?.textContent || '').trim();
            const fullText = (card.textContent || '').replace(/\s+/g, ' ').trim();
            const downloadBtn = card.querySelector(
                '#botao-fatura-aberta-segunda-via, #botao-fatura-atrasada-segunda-via, button'
            );
            return {
                valueText,
                headerText,
                vencText,
                pixText,
                fullText,
                hasDownloadButton: Boolean(downloadBtn),
            };
        });
        /* eslint-enable no-undef */
    });

    if (!Array.isArray(rawCards)) return [];

    return rawCards.map(raw => {
        const value = parseCurrencyFromFreeText(raw.valueText) ?? parseCurrencyFromFreeText(raw.fullText);
        const dueDate = parseDateFromFreeText(raw.vencText) ?? parseDateFromFreeText(raw.fullText);
        const referencePeriod =
            parseReferencePeriodFromFreeText(raw.headerText) ??
            parseReferencePeriodFromFreeText(raw.fullText);
        const codes = extractPaymentCodesFromText(`${raw.pixText} ${raw.fullText}`);

        return {
            value,
            dueDate,
            referencePeriod,
            pixCode: codes.pixCode,
            barcode: codes.barcode,
            hasDownloadButton: Boolean(raw.hasDownloadButton),
        };
    });
}

async function clickCardDownloadAndWaitForPdf(page, cardIndex, setWaiter) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            setWaiter(null);
            reject(new Error('Timed out waiting for CORSAN 2ª via PDF download'));
        }, _otpPollConfig.pdfTimeoutMs);

        setWaiter({
            resolve: (buf) => {
                clearTimeout(timer);
                resolve(buf);
            },
            reject: (err) => {
                clearTimeout(timer);
                reject(err);
            },
        });

        page.evaluate((idx) => {
            /* eslint-disable no-undef */
            const cards = Array.from(
                document.querySelectorAll(
                    'app-card-fatura-em-aberto, card-fatura-atrasada, [data-id="app-card-fatura-em-aberto"], [data-id="app-card-fatura-atrasada"]'
                )
            );
            const card = cards[idx];
            if (!card) throw new Error(`Invoice card index ${idx} not found`);
            const btn =
                card.querySelector('#botao-fatura-aberta-segunda-via, #botao-fatura-atrasada-segunda-via') ||
                Array.from(card.querySelectorAll('button')).find(b =>
                    (b.textContent || '').toUpperCase().includes('2ª VIA') ||
                    (b.textContent || '').toUpperCase().includes('SEGUNDA VIA')
                ) ||
                card.querySelector('button');
            if (!btn) throw new Error('EMITIR 2ª VIA button not found on card');
            btn.click();
            /* eslint-enable no-undef */
        }, cardIndex).catch(err => {
            clearTimeout(timer);
            setWaiter(null);
            reject(err);
        });
    });
}

async function dismissModalIfOpen(page) {
    try {
        await page.evaluate(() => {
            /* eslint-disable no-undef */
            const closeBtn = document.querySelector('.p-dialog-header-close, button[aria-label="Close"], button[aria-label="Fechar"]');
            if (closeBtn) closeBtn.click();
            /* eslint-enable no-undef */
        });
    } catch {
        // ignore
    }
}

// ---------------------------------------------------------------------------
// Gmail OTP Polling & Verification Code Extraction
// ---------------------------------------------------------------------------

async function snapshotRecentMessageIds(address, subject) {
    try {
        if (typeof emailUtils.getRecentMessages === 'function') {
            const msgs = await emailUtils.getRecentMessages(address, subject, 5);
            if (Array.isArray(msgs)) {
                return new Set(msgs.map(m => m?.id).filter(Boolean));
            }
        }
    } catch (err) {
        logger.debug({ err }, 'Could not snapshot pre-existing Gmail messages before OTP request');
    }
    return new Set();
}

async function waitForVerificationCode(address, subject, { afterMs = 0, excludeIds = new Set(), ignoreNumbers = [] } = {}) {
    await sleep(_otpPollConfig.initialDelayMs);
    const deadline = Date.now() + _otpPollConfig.timeoutMs;

    while (Date.now() <= deadline) {
        let messages = [];
        try {
            if (typeof emailUtils.getRecentMessages === 'function') {
                messages = await emailUtils.getRecentMessages(address, subject, 5);
            } else if (typeof emailUtils.getLastMessage === 'function') {
                const last = await emailUtils.getLastMessage(address, subject);
                messages = last ? [last] : [];
            }
        } catch (err) {
            logger.warn({ err }, 'Error while polling Gmail for CORSAN verification code');
        }

        if (Array.isArray(messages)) {
            for (const msg of messages) {
                if (!msg) continue;
                if (msg.id && excludeIds.has(msg.id)) continue;
                if (msg.internalDate !== undefined && msg.internalDate !== null) {
                    const msgTime = Number(msg.internalDate);
                    if (Number.isFinite(msgTime) && afterMs > 0 && msgTime < afterMs - 30_000) {
                        continue;
                    }
                }
                const code = extractVerificationCodeFromMessage(msg, { ignoreNumbers });
                if (code) {
                    return code;
                }
            }
        }

        if (Date.now() + _otpPollConfig.pollIntervalMs > deadline) break;
        await sleep(_otpPollConfig.pollIntervalMs);
    }

    throw new Error('Tempo esgotado aguardando o e-mail com o código de verificação da Corsan.');
}

function findPlainTextPart(payload) {
    if (!payload) return null;
    if (payload.mimeType === 'text/plain' && payload.body?.data) {
        return payload.body.data;
    }
    if (Array.isArray(payload.parts)) {
        for (const part of payload.parts) {
            const found = findPlainTextPart(part);
            if (found) return found;
        }
    }
    return null;
}

function decodeEmailBodyBase64(encodedData) {
    if (!encodedData) return null;
    const fixed = base64Util.fixBase64(encodedData).replace(/\s/g, '');
    const buf = Buffer.from(fixed, 'base64');
    const utf8 = buf.toString('utf8');
    return utf8.includes('\ufffd') ? buf.toString('latin1') : utf8;
}

function extractHTMLBody(message) {
    const encodedData = findHTMLPart(message?.payload);
    return decodeEmailBodyBase64(encodedData);
}

function extractPlainTextBody(message) {
    const encodedData = findPlainTextPart(message?.payload);
    return decodeEmailBodyBase64(encodedData);
}

function htmlToVisibleText(html) {
    if (!html) return '';
    const dom = new JSDOM(html);
    try {
        const doc = dom.window.document;
        doc.querySelectorAll('style, script, head, noscript').forEach(el => el.remove());
        return (doc.body?.textContent || '').replace(/\s+/g, ' ').trim();
    } finally {
        dom.window.close();
    }
}

function extractVerificationCodeFromMessage(message, options = {}) {
    if (!message) return null;

    const html = extractHTMLBody(message);
    if (html) {
        const visibleText = htmlToVisibleText(html);
        const fromHtml = extractVerificationCode(visibleText, options);
        if (fromHtml) return fromHtml;
    }

    const plain = extractPlainTextBody(message);
    if (plain) {
        const fromPlain = extractVerificationCode(plain, options);
        if (fromPlain) return fromPlain;
    }

    if (message.snippet) {
        return extractVerificationCode(message.snippet, options);
    }

    return null;
}

function extractVerificationCode(text, { ignoreNumbers = [] } = {}) {
    if (!text || typeof text !== 'string') return null;

    const ignoredSet = new Set(
        ignoreNumbers
            .map(n => String(n || '').replace(/\D/g, ''))
            .filter(Boolean)
    );

    const isAllowedCode = (candidate) => {
        if (!/^\d{6}$/.test(candidate)) return false;
        if (ignoredSet.has(candidate)) return false;
        return true;
    };

    const normalized = text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();

    // Pass 1: 6 digits (contiguous or spaced) near verification keywords
    const contextualRe = /(?:c[oó]digo|verificac[aã]o|verificaç[aã]o|seguran[cç]a|token|pin)\b/gi;
    const codeAfterKeywordRe = /(?<![0-9#])(?<!\d[./-])((?:\d\s+){5}\d|\d{6})(?!\d)(?![./-]\d)/g;
    let kwMatch;
    while ((kwMatch = contextualRe.exec(normalized)) !== null) {
        const windowText = normalized.slice(kwMatch.index, kwMatch.index + 120);
        codeAfterKeywordRe.lastIndex = 0;
        let codeMatch;
        while ((codeMatch = codeAfterKeywordRe.exec(windowText)) !== null) {
            const candidate = codeMatch[1].replace(/\D/g, '');
            if (isAllowedCode(candidate)) return candidate;
        }
    }

    // Pass 2: Spaced 6 individual digits anywhere (e.g. "4 8 2 9 1 0" from 6 table cells/boxes)
    const spacedRe = /(?<![0-9#])(?<!\d[./-])((?:\d\s+){5}\d)(?!\d)(?![./-]\d)/g;
    let match;
    while ((match = spacedRe.exec(normalized)) !== null) {
        const candidate = match[1].replace(/\D/g, '');
        if (isAllowedCode(candidate)) return candidate;
    }

    // Pass 3: Standalone 6-digit token (not hex color #123456, CEP 12345-678, or formatted decimal/date)
    const standaloneRe = /(?<![0-9A-Fa-f#])(?<!\d[./-])(\d{6})(?!\d)(?![./-]\d)/g;
    while ((match = standaloneRe.exec(normalized)) !== null) {
        const candidate = match[1];
        if (isAllowedCode(candidate)) return candidate;
    }

    return null;
}

// ---------------------------------------------------------------------------
// Metadata Fallbacks (API JSON & Card Text)
// ---------------------------------------------------------------------------

function parseCurrencyFromFreeText(text) {
    if (!text) return null;
    const m = text.match(/R\$\s*(\d+(?:\.\d{3})*[.,]\d{2})/) || text.match(/\b(\d+(?:\.\d{3})*,\d{2})\b/);
    if (!m) return null;
    const val = parseBrazilianCurrency(m[1]);
    return Number.isFinite(val) ? val : null;
}

function parseDateFromFreeText(text) {
    if (!text) return null;
    const vencMatch = text.match(/vencimento\s*:?\s*(\d{2}\/\d{2}\/\d{4})/i) || text.match(/\b(\d{2}\/\d{2}\/\d{4})\b/);
    if (vencMatch) return parseDDMMYYYY(vencMatch[1]);
    const isoMatch = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    if (isoMatch) return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    return null;
}

function parseReferencePeriodFromFreeText(text) {
    if (!text) return null;
    const numericMatch = text.match(/\b(0[1-9]|1[0-2])\/(20\d{2})\b/);
    if (numericMatch) return `${numericMatch[1]}/${numericMatch[2]}`;

    const monthWordRe = /\b([A-Za-zÀ-ÿ]{3,12})\s*(?:\/|\s+de\s+|\s+-\s+|\s+)\s*(20\d{2})\b/gi;
    let m;
    while ((m = monthWordRe.exec(text)) !== null) {
        const monthKey = m[1].toLowerCase();
        const monthNum = MONTH_MAP[monthKey];
        if (monthNum) return `${monthNum}/${m[2]}`;
    }
    return null;
}

function extractPaymentCodesFromText(text) {
    if (!text) return { pixCode: '', barcode: '' };
    const pixMatch = text.match(/(000201[0-9A-Za-z.@\-_:/]{30,300})/);
    const pixCode = pixMatch ? pixMatch[1].trim() : '';
    const barcodeMatch = text.match(/\b(\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d|\d{44,48})\b/);
    const barcode = barcodeMatch ? barcodeMatch[1].replace(/\s+/g, ' ').trim() : '';
    return { pixCode, barcode };
}

function extractDebtsMetadataFromApiPayloads(payloads) {
    const results = [];
    for (const payload of payloads) {
        if (!payload || typeof payload !== 'object') continue;
        const candidates = [
            payload.content?.debitos,
            payload.content?.faturas,
            payload.content?.listaDebitos,
            payload.content,
            payload.dados?.debitos,
            payload.dados,
            payload.debitos,
        ];
        const list = candidates.find(Array.isArray);
        if (!list) continue;

        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const rawVal = item.valor ?? item.valorTotal ?? item.valorDebito ?? item.valorFatura;
            const value = typeof rawVal === 'number'
                ? rawVal
                : (typeof rawVal === 'string' ? parseBrazilianCurrency(rawVal) : null);

            const rawDue = item.dataVencimento ?? item.vencimento ?? '';
            const dueDate = typeof rawDue === 'string' ? parseDateFromFreeText(rawDue) : null;

            let referencePeriod = null;
            if (item.mesLancamento && item.anoLancamento) {
                referencePeriod = `${String(item.mesLancamento).padStart(2, '0')}/${item.anoLancamento}`;
            } else if (typeof item.referencia === 'string') {
                referencePeriod = parseReferencePeriodFromFreeText(item.referencia);
            }

            const pixCode = String(item.pix ?? item.codigoPix ?? item.pixCopiaECola ?? '').trim();
            const barcode = String(item.codigoBarras ?? item.linhaDigitavel ?? '').trim();

            results.push({
                value: Number.isFinite(value) ? value : null,
                dueDate,
                referencePeriod,
                attachmentFilename: '',
                pixCode,
                barcode,
            });
        }
    }
    return results;
}

function mergeInvoiceMetadata(cardMeta = {}, apiMeta = {}) {
    return {
        value: cardMeta.value ?? apiMeta.value ?? null,
        dueDate: cardMeta.dueDate ?? apiMeta.dueDate ?? null,
        referencePeriod: cardMeta.referencePeriod ?? apiMeta.referencePeriod ?? null,
        pixCode: cardMeta.pixCode || apiMeta.pixCode || '',
        barcode: cardMeta.barcode || apiMeta.barcode || '',
        hasDownloadButton: Boolean(cardMeta.hasDownloadButton),
    };
}

function extractInvoiceFieldsFromPDF(pdfData, attachmentFilename = '') {
    let value;
    try {
        value = extractTotalFromPDF(pdfData);
    } catch {
        value = null;
    }
    const dueDate = extractDueDateFromPDF(pdfData);
    const referencePeriod = extractReferencePeriodFromPDF(pdfData);
    const { pixCode, barcode } = extractPaymentCodesFromPDF(pdfData);

    return {
        value,
        dueDate,
        referencePeriod,
        attachmentFilename,
        pixCode,
        barcode,
    };
}

function finalizeInvoiceRecord(pdfResult, fallbackMeta = {}) {
    const value = pdfResult?.value ?? fallbackMeta?.value ?? null;
    if (value === null || !Number.isFinite(value)) {
        return null;
    }

    return {
        dueDate: pdfResult?.dueDate ?? fallbackMeta?.dueDate ?? null,
        value,
        referencePeriod: pdfResult?.referencePeriod ?? fallbackMeta?.referencePeriod ?? null,
        attachmentFilename: pdfResult?.attachmentFilename || '',
        pixCode: pdfResult?.pixCode || fallbackMeta?.pixCode || '',
        barcode: pdfResult?.barcode || fallbackMeta?.barcode || '',
    };
}

// ---------------------------------------------------------------------------
// PDF Persistence & Extraction Helpers
// ---------------------------------------------------------------------------

async function persistPDFBuffer(pdfBuffer) {
    if (!pdfBuffer.toString('ascii', 0, 5).startsWith('%PDF')) {
        throw new Error('Downloaded content is not a valid PDF');
    }

    await fs.promises.mkdir(DOWNLOADS_DIR, { recursive: true });
    const filename = `corsan_fatura_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.pdf`;
    await fs.promises.writeFile(path.join(DOWNLOADS_DIR, filename), pdfBuffer);
    return { buffer: pdfBuffer, filename };
}

function extractPDFBufferFromApiBody(body) {
    try {
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
            const bodyBuffer = Buffer.from(body);
            if (bodyBuffer.toString('ascii', 0, 5).startsWith('%PDF')) return bodyBuffer;
            body = bodyBuffer.toString('utf8');
        }

        const json = JSON.parse(body);
        const encodedPdf =
            json.content?.bytes ||
            json.content?.arquivo ||
            (typeof json.content === 'string' ? json.content : null) ||
            json.dados?.arquivo ||
            json.dados?.bytes ||
            json.bytes ||
            json.arquivo ||
            json.pdf ||
            json.base64;

        if (!encodedPdf) return null;

        const pdfData = Buffer.isBuffer(encodedPdf)
            ? encodedPdf
            : Buffer.from(encodedPdf, 'base64');
        return pdfData.toString('ascii', 0, 5).startsWith('%PDF') ? pdfData : null;
    } catch {
        return null;
    }
}

async function parsePDFBuffer(buffer) {
    let pdf = null;
    try {
        const pdfjsLib = await loadPdfjs();
        pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buffer) }).promise;

        const pages = [];
        for (let i = 1; i <= pdf.numPages; i++) {
            const page = await pdf.getPage(i);
            const textContent = await page.getTextContent();

            const texts = textContent.items.map(item => ({
                x: item.transform[4],
                y: item.transform[5],
                R: [{ T: encodeURIComponent(item.str) }],
            }));

            pages.push({ Texts: texts });
            page.cleanup?.();
        }

        return { Pages: pages };
    } catch (e) {
        logger.error({ err: e }, 'Failed to parse PDF with pdf.js');
        throw new Error('Failed to parse CORSAN PDF', { cause: e });
    } finally {
        await pdf?.destroy?.().catch(() => {});
    }
}

function decodeText(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

function extractTotalFromPDF(pdfData) {
    const amountPattern = '\\d+(?:\\.\\d{3})*[\\.,]\\d{2}';
    const currencyRegex = new RegExp(`R\\$\\s*(${amountPattern})`);
    const amountRegex = new RegExp(`(${amountPattern})`);

    for (const page of pdfData.Pages) {
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (isInvoiceTotalLabel(decoded)) {
                const match = decoded.match(currencyRegex) || decoded.match(amountRegex);
                if (match) {
                    return parseBrazilianCurrency(match[1]);
                }
            }
        }
    }

    for (const page of pdfData.Pages) {
        let totalY = null;
        const totalItems = [];
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (isInvoiceTotalLabel(decoded)) {
                totalY = text.y;
                totalItems.push(text);
            }
        }
        if (totalY !== null) {
            const candidates = page.Texts.filter(t =>
                Math.abs(t.y - totalY) < 20 && !totalItems.includes(t)
            );
            for (const candidate of candidates) {
                const decoded = decodeText(candidate.R[0].T);
                const match = decoded.match(currencyRegex) || decoded.match(amountRegex);
                if (match) {
                    return parseBrazilianCurrency(match[1]);
                }
            }
        }
    }

    logger.warn({ pageCount: pdfData.Pages.length }, 'CORSAN invoice total was not found in PDF');
    throw new Error('TOTAL (R$) not found in CORSAN PDF');
}

function isInvoiceTotalLabel(value) {
    return /^\s*TOTAL\s+(?:\(R\$\)|A\s+PAGAR)(?:\s+R\$)?(?:\s+\d+(?:\.\d{3})*[.,]\d{2})?\s*$/i.test(value);
}

function extractDueDateFromPDF(pdfData) {
    const dateRegex = /(\d{2}\/\d{2}\/\d{4})/;

    for (const page of pdfData.Pages) {
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('vencimento')) {
                const match = decoded.match(dateRegex);
                if (match) {
                    return parseDDMMYYYY(match[1]);
                }
            }
        }
    }

    for (const page of pdfData.Pages) {
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('venc.')) {
                const match = decoded.match(dateRegex);
                if (match) {
                    return parseDDMMYYYY(match[1]);
                }
            }
        }
    }

    for (const page of pdfData.Pages) {
        let vencItem = null;

        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('vencimento')) {
                vencItem = text;
            }
        }

        if (!vencItem) continue;

        const candidates = page.Texts.filter(t => {
            if (t === vencItem) return false;
            const decoded = decodeText(t.R[0].T);
            if (decoded.toLowerCase().includes('emiss')) return false;
            if (Math.abs(t.y - vencItem.y) > 50) return false;
            return decoded.match(dateRegex);
        });

        candidates.sort((a, b) => Math.abs(a.x - vencItem.x) - Math.abs(b.x - vencItem.x));

        for (const candidate of candidates) {
            const decoded = decodeText(candidate.R[0].T);
            const match = decoded.match(dateRegex);
            if (match) {
                return parseDDMMYYYY(match[1]);
            }
        }
    }

    for (const page of pdfData.Pages) {
        let vencItem = null;
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('venc')) {
                vencItem = text;
                break;
            }
        }

        if (!vencItem) continue;

        const candidates = page.Texts.filter(t => {
            const decoded = decodeText(t.R[0].T);
            return Math.abs(t.y - vencItem.y) < 100 && decoded.match(dateRegex);
        });

        if (candidates.length > 0) {
            candidates.sort((a, b) => Math.abs(a.x - vencItem.x) - Math.abs(b.x - vencItem.x));
            const match = decodeText(candidates[0].R[0].T).match(dateRegex);
            if (match) return parseDDMMYYYY(match[1]);
        }
    }

    logger.warn({ pageCount: pdfData.Pages.length }, 'CORSAN invoice due date was not found in PDF');
    return null;
}

function extractReferencePeriodFromPDF(pdfData) {
    for (const page of pdfData.Pages) {
        let refY = null;
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toUpperCase().includes('REFERÊNCIA') || decoded.toUpperCase().includes('REFERENCIA')) {
                const monthMatch = decoded.match(/([A-Za-zÀ-ÿ]{2,})\/(\d{4})/);
                if (monthMatch) {
                    const [, monthStr, year] = monthMatch;
                    const monthNum = MONTH_MAP[monthStr.toLowerCase()];
                    if (monthNum) return `${monthNum}/${year}`;
                }
                const numericMatch = decoded.match(/\b(0[1-9]|1[0-2])\/(\d{4})\b/);
                if (numericMatch) return `${numericMatch[1]}/${numericMatch[2]}`;
                refY = text.y;
            }
        }
        if (refY !== null) {
            const candidates = page.Texts.filter(t => Math.abs(t.y - refY) < 15);
            for (const candidate of candidates) {
                const decoded = decodeText(candidate.R[0].T);
                const monthMatch = decoded.match(/([A-Za-zÀ-ÿ]{2,})\/(\d{4})/);
                if (monthMatch) {
                    const [, monthStr, year] = monthMatch;
                    const monthNum = MONTH_MAP[monthStr.toLowerCase()];
                    if (monthNum) return `${monthNum}/${year}`;
                }
                const numericMatch = decoded.match(/\b(0[1-9]|1[0-2])\/(\d{4})\b/);
                if (numericMatch) return `${numericMatch[1]}/${numericMatch[2]}`;
            }
        }
    }

    return null;
}

function extractPaymentCodesFromPDF(pdfData) {
    let pixCode = '';
    let barcode = '';
    if (!pdfData?.Pages) return { pixCode, barcode };

    const allDecoded = [];
    for (const page of pdfData.Pages) {
        for (const text of page.Texts || []) {
            if (text?.R?.[0]?.T) {
                allDecoded.push(decodeText(text.R[0].T));
            }
        }
    }
    const joined = allDecoded.join(' ');
    return extractPaymentCodesFromText(joined);
}

function parseDDMMYYYY(str) {
    const [day, month, year] = str.split('/').map(Number);
    return new Date(year, month - 1, day);
}

export {
    fetch,
    testConnector,
    extractHTMLBody,
    extractPlainTextBody,
    extractVerificationCode,
    extractVerificationCodeFromMessage,
    extractPDFBufferFromApiBody,
    extractTotalFromPDF,
    extractDueDateFromPDF,
    extractReferencePeriodFromPDF,
    extractPaymentCodesFromPDF,
    isValidCorsanSessionToken,
    isAllowedPortalUrl,
    parseBrazilianCurrency,
    setParsePDFBuffer,
    setOtpPollConfig,
    clearSessionCache,
    findHTMLPart,
    DOWNLOADS_DIR,
    CORSAN_LOGIN_URL,
};
export default { fetch, testConnector };
