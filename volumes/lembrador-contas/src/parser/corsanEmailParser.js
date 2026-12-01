import emailUtils from '../util/emailUtils.js';
import base64Util from '../util/base64Util.js';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import path from 'path';
import logger from '../util/logger.js';
import { findHTMLPart, parseBrazilianCurrency } from './parserHelpers.js';

const DOWNLOADS_DIR = path.join(process.cwd(), 'downloads');
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ALLOWED_BILL_HOSTS = new Set([
    'corsan.rs.gov.br',
    'cliente.aegea.com.br',
    'api.aegea.com.br',
]);
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'stylesheet', 'font', 'media']);
const DOWNLOADS_RETENTION_DAYS = parseInt(process.env.DOWNLOADS_RETENTION_DAYS || '7', 10);
const BROWSER_IDLE_TIMEOUT_MS = parseInt(process.env.PUPPETEER_IDLE_TIMEOUT_MS || '60000', 10);

// Lazy-loaded heavy modules (avoids loading Chromium bindings & PDF.js into memory until actually needed)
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

// Reusable Puppeteer browser instance with concurrency mutex & idle auto-shutdown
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

// Non-blocking cleanup of old downloads
async function cleanupDownloads() {
    try {
        const files = await fs.promises.readdir(DOWNLOADS_DIR);
        const now = Date.now();
        const maxAge = DOWNLOADS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        for (const file of files) {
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

// Allow tests to inject a custom PDF parser (for mocking)
let _parsePDFBufferFn = null;

function setParsePDFBuffer(fn) {
    _parsePDFBufferFn = fn;
}

async function fetch(address, subject, period) {
    const startDate = new Date(period.year, period.month, 1);
    const endDate = new Date(period.year, period.month + 1, 0);

    const messages = await emailUtils.getMessagesByDateInterval(address, subject, startDate, endDate);
    if (!messages || messages.length === 0) {
        logger.warn({ year: period.year, month: period.month + 1 }, 'No CORSAN email found for period');
        return [];
    }

    const message = messages[0];
    const parsedData = await parseEmailData(message);

    if (!parsedData) {
        return []
    }
    
    return [parsedData]
}

async function parseEmailData(message) {
    try {
        const html = extractHTMLBody(message);
        if (!html) throw new Error('No HTML body found in CORSAN email');

        const pdfUrl = extractPDFLink(html);
        if (!pdfUrl) throw new Error('No PDF link found in CORSAN email HTML');

        const downloaded = await downloadPDF(pdfUrl);
        const pdfBuffer = downloaded.buffer;
        const attachmentFilename = downloaded.filename || '';
        const pdfData = await (_parsePDFBufferFn || parsePDFBuffer)(pdfBuffer);

        const value = extractTotalFromPDF(pdfData);
        const dueDate = extractDueDateFromPDF(pdfData);
        const referencePeriod = extractReferencePeriodFromPDF(pdfData);
        const { pixCode, barcode } = extractPaymentCodesFromPDF(pdfData);

        logger.info({ hasReferencePeriod: Boolean(referencePeriod), attachmentFilename: Boolean(attachmentFilename) }, 'CORSAN invoice parsed');

        return { dueDate, value, referencePeriod, attachmentFilename, pixCode, barcode };
    } catch (e) {
        logger.error({ err: e }, 'Failed to parse CORSAN email');
        return null;
    }
}

function extractHTMLBody(message) {
    const encodedData = findHTMLPart(message.payload);
    if (!encodedData) return null;
    const fixed = base64Util.fixBase64(encodedData);
    return base64Util.base64ToText(fixed);
}

const FAST_INVOICE_LINK_RE = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>[^<]*Clique aqui para ver sua fatura/i;

function extractPDFLink(html) {
    if (!html) return null;
    const fastMatch = FAST_INVOICE_LINK_RE.exec(html);
    if (fastMatch && fastMatch[1]) {
        const decodedHref = fastMatch[1].replace(/&amp;/g, '&');
        return isAllowedBillUrl(decodedHref) ? new URL(decodedHref).href : null;
    }

    const dom = new JSDOM(html);
    try {
        const anchors = dom.window.document.querySelectorAll('a');
        const link = Array.from(anchors).find(a =>
            a.textContent.includes('Clique aqui para ver sua fatura')
        );
        if (!link) return null;
        const href = link.getAttribute('href') || link.href;
        return isAllowedBillUrl(href) ? new URL(href).href : null;
    } finally {
        dom.window.close();
    }
}

function isAllowedBillUrl(value) {
    try {
        const parsedUrl = new URL(value);
        return parsedUrl.protocol === 'https:' &&
            ALLOWED_BILL_HOSTS.has(parsedUrl.hostname) &&
            !parsedUrl.port &&
            !parsedUrl.username &&
            !parsedUrl.password;
    } catch {
        return false;
    }
}

async function downloadPDF(url) {
    if (!isAllowedBillUrl(url)) {
        throw new Error('Blocked PDF URL outside approved domains');
    }


    const apiUrl = getAegeaApiUrl(url);
    if (apiUrl) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);
        try {
            const response = await globalThis.fetch(apiUrl, {
                signal: controller.signal,
                redirect: 'error',
                headers: {
                    accept: 'application/json',
                    origin: 'https://cliente.aegea.com.br',
                    referer: 'https://cliente.aegea.com.br/',
                    'user-agent': BROWSER_USER_AGENT,
                },
            });
            const contentType = response.headers?.get('content-type') || 'unknown';
            if (response.status >= 200 && response.status < 300) {
                const responseBody = Buffer.from(await response.arrayBuffer());
                const pdfBuffer = extractPDFBufferFromApiBody(responseBody);
                if (pdfBuffer) {
                    logger.debug({ pdfBytes: pdfBuffer.length }, 'PDF decoded from direct Aegea API fetch');
                    return persistPDFBuffer(pdfBuffer);
                }
                logger.warn({ status: response.status, contentType }, 'Direct Aegea API returned no PDF payload; falling back to browser');
            } else {
                logger.warn({ status: response.status, contentType }, 'Direct Aegea API failed; falling back to browser');
            }
        } catch (e) {
            logger.warn({ errorName: e.name }, 'Direct Aegea API fetch failed; falling back to browser');
        } finally {
            clearTimeout(timeoutId);
        }
    }

    let page = null;
    _activePages++;
    try {
        const browser = await getBrowser();
        
        page = await browser.newPage();
        await page.setRequestInterception(true);
        page.on('request', request => {
            const resourceType = typeof request.resourceType === 'function' ? request.resourceType() : '';
            const allowed = isAllowedBillUrl(request.url()) && !BLOCKED_RESOURCE_TYPES.has(resourceType);
            const requestAction = allowed
                ? request.continue()
                : request.abort();
            requestAction.catch(error => {
                logger.warn({ err: error }, 'Could not enforce approved PDF request host');
            });
        });
        
        // Set user agent to avoid blocking
        await page.setUserAgent(BROWSER_USER_AGENT);
        
        // Set up response handler to capture the PDF download
        const pdfBuffer = await new Promise((resolve, reject) => {
            (async () => {
                let resolved = false;

                const responseHandler = async (response) => {
                    try {
                        const contentType = response.headers()['content-type'] || '';
                        const status = response.status();
                        const responseUrl = response.url();
                        logger.debug({ status, contentType }, 'Received invoice download response');

                        // Try to get the buffer for all successful responses
                        if (status >= 200 && status < 400) {
                            try {
                                const buffer = await response.buffer();

                                // Check if it's a PDF by magic number
                                if (buffer.length > 5 && buffer.toString('ascii', 0, 5).startsWith('%PDF')) {
                                    logger.debug({ pdfBytes: buffer.length }, 'PDF response detected');
                                    if (!resolved) {
                                        resolved = true;
                                        resolve(buffer);
                                    }
                                    return;
                                }

                                // Accept if content-type indicates PDF
                                if (contentType.includes('application/pdf')) {
                                    logger.debug({ pdfBytes: buffer.length }, 'PDF response detected by content type');
                                    if (!resolved) {
                                        resolved = true;
                                        resolve(buffer);
                                    }
                                    return;
                                }

                                // Check if this is the API response with PDF data
                                if (responseUrl.includes('/fatura-eletronica/download')) {
                                    try {
                                        const text = buffer.toString('utf-8');
                                        const json = JSON.parse(text);

                                        // Check for base64 bytes in response.content.bytes (new format)
                                        if (json.content && json.content.bytes) {
                                            try {
                                                const pdfData = Buffer.from(json.content.bytes, 'base64');
                                                if (pdfData.toString('ascii', 0, 5).startsWith('%PDF')) {
                                                    logger.debug({ pdfBytes: pdfData.length }, 'PDF decoded from API response');
                                                    if (!resolved) {
                                                        resolved = true;
                                                        resolve(pdfData);
                                                    }
                                                    return;
                                                }
                                            } catch (e) {
                                                logger.warn({ err: e }, 'Failed to decode PDF bytes from API response');
                                            }
                                        }

                                        // Check if there's base64 encoded PDF data in dados.arquivo (legacy format)
                                        if (json.dados && json.dados.arquivo) {
                                            let pdfData = json.dados.arquivo;

                                            // If it's base64 encoded
                                            if (typeof pdfData === 'string' && !pdfData.startsWith('%PDF')) {
                                                try {
                                                    pdfData = Buffer.from(pdfData, 'base64');
                                                } catch (e) {
                                                    logger.warn({ err: e }, 'Failed to decode legacy PDF payload');
                                                }
                                            }

                                            if (Buffer.isBuffer(pdfData) && pdfData.toString('ascii', 0, 5).startsWith('%PDF')) {
                                                logger.debug({ pdfBytes: pdfData.length }, 'PDF decoded from legacy API response');
                                                if (!resolved) {
                                                    resolved = true;
                                                    resolve(pdfData);
                                                }
                                                return;
                                            }
                                        }

                                        // Check for URL pointing to PDF
                                        if (json.url || json.downloadUrl || json.pdfUrl) {
                                            logger.debug('API response contains a PDF URL');
                                        }
                                    } catch (e) {
                                        logger.warn({ err: e }, 'Could not parse API response as JSON');
                                    }
                                }
                            } catch (e) {
                                logger.warn({ err: e }, 'Could not read invoice response body');
                            }
                        }
                    } catch (e) {
                        logger.warn({ err: e }, 'Invoice response handler failed');
                    }
                };

                page.on('response', responseHandler);

                // Navigate to the URL
                try {
                    const response = await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
                    logger.debug({ status: response?.status() }, 'Invoice page navigation completed');
                } catch (e) {
                    logger.warn({ errorName: e.name }, 'Invoice page navigation failed; captured PDF may still be available');
                }

                if (!resolved) {
                    const apiUrl = getAegeaApiUrl(url);
                    if (apiUrl) {
                        try {
                            const apiResponse = await page.evaluate(async endpoint => {
                                const controller = new AbortController();
                                const timeoutId = setTimeout(() => controller.abort(), 10000);
                                try {
                                    const response = await fetch(endpoint, { signal: controller.signal });
                                    return { status: response.status, body: await response.text() };
                                } finally {
                                    clearTimeout(timeoutId);
                                }
                            }, apiUrl);

                            if (apiResponse.status >= 200 && apiResponse.status < 400) {
                                const pdfData = extractPDFBufferFromApiBody(apiResponse.body);
                                if (pdfData) {
                                    logger.debug({ pdfBytes: pdfData.length }, 'PDF decoded from browser API fetch');
                                    resolved = true;
                                    resolve(pdfData);
                                }
                            }
                        } catch (e) {
                            logger.warn({ err: e }, 'Could not fetch Aegea API response from browser page');
                        }
                    }
                }

                // If no PDF found yet, try to find download links on the page
                if (!resolved) {
                    try {
                        const downloadLinks = await page.evaluate(() => {
                            const links = [];
                            // eslint-disable-next-line no-undef
                            document.querySelectorAll('a[href*=".pdf"], a[download*=".pdf"], a[href*="download"]').forEach(link => {
                                links.push(link.href);
                            });
                            return links;
                        });

                        if (downloadLinks.length > 0) {
                            logger.debug({ downloadLinkCount: downloadLinks.length }, 'Invoice page contains download links');
                            const downloadUrl = downloadLinks[0];
                            await page.goto(downloadUrl, { waitUntil: 'networkidle0', timeout: 30000 });
                            await new Promise(r => setTimeout(r, 2000));
                        }
                    } catch (e) {
                        logger.warn({ errorName: e.name }, 'Could not search invoice page for download links');
                    }
                }

                if (!resolved) {
                    reject(new Error('No PDF received from approved invoice URL'));
                }
            })().catch(reject);
        });
        
        return await persistPDFBuffer(pdfBuffer);
    } catch (e) {
        logger.error({ err: e }, 'Failed to download PDF via browser');
        throw e;
    } finally {
        if (page) {
            await page.close().catch(() => {});
        }
        _activePages = Math.max(0, _activePages - 1);
        scheduleIdleClose();
    }
}

async function persistPDFBuffer(pdfBuffer) {
    if (!pdfBuffer.toString('ascii', 0, 5).startsWith('%PDF')) {
        throw new Error('Downloaded content is not a valid PDF');
    }

    await fs.promises.mkdir(DOWNLOADS_DIR, { recursive: true });
    const filename = `corsan_fatura_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.pdf`;
    await fs.promises.writeFile(path.join(DOWNLOADS_DIR, filename), pdfBuffer);
    return { buffer: pdfBuffer, filename };
}

function getAegeaApiUrl(url) {
    try {
        const parsedUrl = new URL(url);
        if (
            parsedUrl.protocol !== 'https:' ||
            parsedUrl.hostname !== 'cliente.aegea.com.br' ||
            parsedUrl.port ||
            parsedUrl.username ||
            parsedUrl.password
        ) return null;
        parsedUrl.hostname = 'api.aegea.com.br';
        parsedUrl.pathname = `/external/agencia-virtual/app/v1/publico${parsedUrl.pathname}`;
        return parsedUrl.toString();
    } catch {
        return null;
    }
}

function extractPDFBufferFromApiBody(body) {
    try {
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
            const bodyBuffer = Buffer.from(body);
            if (bodyBuffer.toString('ascii', 0, 5).startsWith('%PDF')) return bodyBuffer;
            body = bodyBuffer.toString('utf8');
        }

        const json = JSON.parse(body);
        const encodedPdf = json.content?.bytes || json.dados?.arquivo;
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
                R: [{ T: encodeURIComponent(item.str) }]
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

    // Pass 2: separate label + value on same line (proximity ±15px)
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

    // Pass 1: Look for "Vencimento" with date on same line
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

    // Pass 2: Look for "Venc." or other shortened labels with date on same line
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

    // Pass 3: Find "Vencimento" header, then search nearby y lines for date
    for (const page of pdfData.Pages) {
        let vencItem = null;

        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('vencimento')) {
                vencItem = text;
            }
        }

        if (!vencItem) continue;

        // Find candidates on nearby y lines (increased tolerance to 50px)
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

    // Pass 4: Broader search - find any date that appears near "vencimento" anywhere on page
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

        // Find all dates on same horizontal band (within 100px vertically)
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
    const monthMap = {
        jan: '01', janv: '01', janeiro: '01',
        fev: '02', feb: '02', fevereiro: '02',
        mar: '03', marzo: '03', março: '03',
        abr: '04', avr: '04', abril: '04',
        mai: '05', mayo: '05', maio: '05',
        jun: '06', junio: '06', junho: '06',
        jul: '07', julio: '07', julho: '07',
        ago: '08', agos: '08', agosto: '08',
        set: '09', sept: '09', setembro: '09', out: '10', outubro: '10',
        nov: '11', noviembre: '11', novembro: '11',
        dez: '12', dec: '12', diciembre: '12', dezembro: '12'
    };

    for (const page of pdfData.Pages) {
        let refY = null;
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toUpperCase().includes('REFERÊNCIA') || decoded.toUpperCase().includes('REFERENCIA')) {
                // Check if the date is on the same line
                const monthMatch = decoded.match(/([A-Za-z]{2,})\/(\d{4})/);
                if (monthMatch) {
                    const [, monthStr, year] = monthMatch;
                    const monthNum = monthMap[monthStr.toLowerCase()];
                    if (monthNum) return `${monthNum}/${year}`;
                }
                const numericMatch = decoded.match(/\b(0[1-9]|1[0-2])\/(\d{4})\b/);
                if (numericMatch) return `${numericMatch[1]}/${numericMatch[2]}`;
                refY = text.y;
            }
        }
        // Check nearby items on the same line as "REFERÊNCIA"
        if (refY !== null) {
            const candidates = page.Texts.filter(t => Math.abs(t.y - refY) < 15);
            for (const candidate of candidates) {
                const decoded = decodeText(candidate.R[0].T);
                const monthMatch = decoded.match(/([A-Za-z]{2,})\/(\d{4})/);
                if (monthMatch) {
                    const [, monthStr, year] = monthMatch;
                    const monthNum = monthMap[monthStr.toLowerCase()];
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
    const pixMatch = joined.match(/(000201[0-9A-Za-z.@\-_:/]{30,300})/);
    if (pixMatch) {
        pixCode = pixMatch[1].trim();
    }
    const barcodeMatch = joined.match(/\b(\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d|\d{44,48})\b/);
    if (barcodeMatch) {
        barcode = barcodeMatch[1].replace(/\s+/g, ' ').trim();
    }
    return { pixCode, barcode };
}

function parseDDMMYYYY(str) {
    const [day, month, year] = str.split('/').map(Number);
    return new Date(year, month - 1, day);
}

export { fetch, parseEmailData, extractHTMLBody, extractPDFLink, extractTotalFromPDF, extractDueDateFromPDF, extractReferencePeriodFromPDF, extractPaymentCodesFromPDF, parseBrazilianCurrency, setParsePDFBuffer, findHTMLPart, DOWNLOADS_DIR };
export default { fetch };
