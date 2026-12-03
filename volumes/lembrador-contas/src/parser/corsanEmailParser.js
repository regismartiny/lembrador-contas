import fs from 'fs';
import path from 'path';
import logger from '../util/logger.js';
import corsanAuth from '../util/corsanAuth.js';
import { findHTMLPart, parseBrazilianCurrency } from './parserHelpers.js';

const DOWNLOADS_DIR = path.join(process.cwd(), 'downloads');
const AEGEA_API_BASE = 'https://api.aegea.com.br/external/agencia-virtual/app/v1';
const CORSAN_ORIGIN = 'https://cliente.corsan.com.br';
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function getApimSubscriptionKey() {
    return corsanAuth.getApimSubscriptionKey();
}

function getInitialTenantId() {
    return corsanAuth.getInitialTenantId();
}

const DOWNLOADS_RETENTION_DAYS = parseInt(process.env.DOWNLOADS_RETENTION_DAYS || '7', 10);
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

let _pdfjsPromise = null;
let _parsePDFBufferFn = null;
let _cachedCorsanTenantId = null;

const _inflightInvoiceLoads = new Map();
const _recentSnapshots = new Map();
const _materializedPdfCache = new Map();

async function loadPdfjs() {
    if (!_pdfjsPromise) {
        _pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
    }
    return _pdfjsPromise;
}

function setParsePDFBuffer(fn) {
    _parsePDFBufferFn = fn;
}

function clearSessionCache() {
    _inflightInvoiceLoads.clear();
    _recentSnapshots.clear();
    _materializedPdfCache.clear();
    _cachedCorsanTenantId = null;
}

// Non-blocking cleanup of old downloads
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

// ---------------------------------------------------------------------------
// Authenticated Aegea / Corsan HTTP Client (No Puppeteer, No reCAPTCHA)
// ---------------------------------------------------------------------------

function buildAegeaHeaders(accessToken, tenantId = getInitialTenantId()) {
    const headers = {
        'Ocp-Apim-Subscription-Key': getApimSubscriptionKey(),
        'Accept': 'application/json',
        'Origin': CORSAN_ORIGIN,
        'Referer': `${CORSAN_ORIGIN}/`,
        'Mostrar-Erro': 'false',
        'User-Agent': BROWSER_USER_AGENT,
    };
    const resolvedTenant = tenantId || getInitialTenantId();
    if (resolvedTenant) {
        headers['X-TenantID'] = resolvedTenant;
    }
    if (accessToken) {
        headers['Authorization'] = `Bearer ${accessToken}`;
    }
    return headers;
}

async function aegeaRequest(endpointPath, { method = 'GET', query = null, body = null, accessToken = '', tenantId = getInitialTenantId() } = {}) {
    const url = new URL(`${AEGEA_API_BASE}${endpointPath}`);
    if (query && typeof query === 'object') {
        for (const [k, v] of Object.entries(query)) {
            if (v !== undefined && v !== null && v !== '') {
                url.searchParams.set(k, String(v));
            }
        }
    }

    const headers = buildAegeaHeaders(accessToken, tenantId);
    const fetchOpts = {
        method,
        headers,
        signal: AbortSignal.timeout(20000),
    };
    if (body !== null && body !== undefined) {
        headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(body);
    }

    const response = await globalThis.fetch(url.toString(), fetchOpts);
    const rawBuffer = Buffer.from(await response.arrayBuffer());
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();

    if (!response.ok) {
        let detail = `HTTP ${response.status} em ${endpointPath}`;
        try {
            const errJson = JSON.parse(rawBuffer.toString('utf8'));
            const parts = [errJson?.error, errJson?.description, errJson?.message].filter(Boolean);
            if (parts.length > 0) detail = parts.join(': ');
        } catch {
            // keep HTTP status fallback
        }
        const err = new Error(detail);
        err.status = response.status;
        throw err;
    }

    return { status: response.status, contentType, buffer: rawBuffer };
}

async function resolveCorsanTenantIdFallback() {
    if (_cachedCorsanTenantId) return _cachedCorsanTenantId;
    const initialTenant = getInitialTenantId();
    try {
        const { buffer } = await aegeaRequest('/publico/unidade', {
            tenantId: initialTenant,
        });
        const json = JSON.parse(buffer.toString('utf8'));
        const groups = Array.isArray(json?.content) ? json.content : [];
        for (const group of groups) {
            const unidades = Array.isArray(group?.unidades) ? group.unidades : [];
            const corsan = unidades.find(u =>
                String(u?.dominio || '').toLowerCase() === 'corsan' ||
                String(u?.nomeConcessionaria || u?.nome || '').toLowerCase().includes('corsan')
            );
            if (corsan?.tenantIDCorporativo) {
                _cachedCorsanTenantId = corsan.tenantIDCorporativo;
                return _cachedCorsanTenantId;
            }
        }
    } catch (err) {
        logger.debug({ err }, 'Could not fetch /publico/unidade fallback for Corsan tenantId');
    }
    return initialTenant;
}

export async function fetchLinkedMatriculas(accessToken) {
    const token = accessToken || await corsanAuth.getValidAccessToken();
    const fallbackTenant = await resolveCorsanTenantIdFallback();
    const { buffer } = await aegeaRequest('/cliente/matriculas', {
        accessToken: token,
        tenantId: fallbackTenant,
    });
    const json = JSON.parse(buffer.toString('utf8'));
    const ligacoesRaw = Array.isArray(json?.content?.ligacoes) ? json.content.ligacoes : [];

    return ligacoesRaw.map(lig => ({
        numeroLigacao: String(lig?.numeroLigacao || '').trim(),
        numeroSequencialResponsavel: lig?.numeroSequencialResponsavel ?? 0,
        zonaLigacao: lig?.zonaLigacao ?? 0,
        situacaoLigacao: String(lig?.situacaoLigacao || ''),
        nomeCliente: String(lig?.nomeCliente || json?.content?.nomeCliente || ''),
        tenantId: lig?.unidade?.tenantIDCorporativo || fallbackTenant,
        concessionaria: String(lig?.unidade?.nomeConcessionaria || lig?.unidade?.nome || 'Corsan'),
    })).filter(l => Boolean(l.numeroLigacao));
}

function selectTargetLigacao(ligacoes, requestedMatricula = '') {
    if (!Array.isArray(ligacoes) || ligacoes.length === 0) {
        throw new Error('Nenhum imóvel/matrícula vinculado encontrado na sua conta da Agência Virtual Corsan.');
    }

    const wantedDigits = String(requestedMatricula || '').replace(/\D/g, '');
    if (!wantedDigits) {
        if (ligacoes.length === 1) return ligacoes[0];
        const available = ligacoes.map(l => l.numeroLigacao).join(', ');
        throw new Error(`A conta possui múltiplas matrículas (${available}). Informe a matrícula desejada no conector da Corsan.`);
    }

    const exact = ligacoes.find(l => l.numeroLigacao.replace(/\D/g, '') === wantedDigits);
    if (exact) return exact;

    // Handle matrícula entered with check-digit (e.g. 1234567-X vs 1234567)
    const prefixMatch = ligacoes.find(l => {
        const clean = l.numeroLigacao.replace(/\D/g, '');
        return clean && (wantedDigits.startsWith(clean) || clean.startsWith(wantedDigits));
    });
    if (prefixMatch) return prefixMatch;

    const available = ligacoes.map(l => l.numeroLigacao).join(', ');
    throw new Error(`Matrícula ${wantedDigits} não encontrada na conta autenticada (disponíveis: ${available}).`);
}

// ---------------------------------------------------------------------------
// Entry points: fetch & testConnector
// ---------------------------------------------------------------------------

async function fetch(_address, _subject, period, options = {}) {
    const requestedMatricula = options?.matricula || process.env.CORSAN_MATRICULA || '';

    try {
        const snapshot = await getAccountInvoicesShared({
            requestedMatricula,
            bypassCache: Boolean(options?.bypassSnapshotCache),
        });
        if (!snapshot || snapshot.items.length === 0) {
            return [];
        }

        const matchedRaw = findInvoiceForPeriod(snapshot.items, period);
        if (!matchedRaw) {
            return [];
        }

        const materialized = await materializeInvoiceWithPdf(matchedRaw, snapshot.ligacao);
        return materialized ? [materialized] : [];
    } catch (err) {
        logger.error({ err }, 'Failed to fetch CORSAN invoice via authenticated API');
        return [];
    }
}

async function testConnector(email = {}) {
    const requestedMatricula = email?.matricula || process.env.CORSAN_MATRICULA || '';
    const snapshot = await getAccountInvoicesShared({
        requestedMatricula,
        bypassCache: true,
    });

    if (!snapshot.items || snapshot.items.length === 0) {
        return {
            success: true,
            parsed: [],
            message: `Conectado com sucesso (Matrícula ${snapshot.ligacao.numeroLigacao} — nenhuma fatura encontrada no histórico).`,
        };
    }

    // Materialize the most recent invoice (including PDF check) to prove end-to-end extraction
    const latestItem = snapshot.items[0];
    const materialized = await materializeInvoiceWithPdf(latestItem, snapshot.ligacao);

    return {
        success: true,
        parsed: materialized || latestItem,
        message: `Matrícula ${snapshot.ligacao.numeroLigacao}: ${snapshot.items.length} fatura(s) carregada(s).`,
    };
}

async function getAccountInvoicesShared({ requestedMatricula = '', bypassCache = false }) {
    const cacheKey = `mat:${String(requestedMatricula || '').replace(/\D/g, '') || 'default'}`;

    if (!bypassCache) {
        const snap = _recentSnapshots.get(cacheKey);
        if (snap && Date.now() - snap.timestamp < SNAPSHOT_TTL_MS) {
            return snap.data;
        }
    }

    if (_inflightInvoiceLoads.has(cacheKey)) {
        return _inflightInvoiceLoads.get(cacheKey);
    }

    const loadPromise = (async () => {
        const accessToken = await corsanAuth.getValidAccessToken();
        const ligacoes = await fetchLinkedMatriculas(accessToken);
        const ligacao = selectTargetLigacao(ligacoes, requestedMatricula);

        const [openDebts, historyItems] = await Promise.all([
            fetchOpenDebtsForLigacao(accessToken, ligacao),
            fetchInvoiceHistoryForLigacao(accessToken, ligacao),
        ]);

        const mergedItems = mergeOpenAndHistoryItems(openDebts, historyItems, ligacao);
        const data = { ligacao, items: mergedItems };
        _recentSnapshots.set(cacheKey, { timestamp: Date.now(), data });
        return data;
    })().finally(() => {
        _inflightInvoiceLoads.delete(cacheKey);
    });

    _inflightInvoiceLoads.set(cacheKey, loadPromise);
    return loadPromise;
}

async function fetchOpenDebtsForLigacao(accessToken, ligacao) {
    try {
        const { buffer } = await aegeaRequest('/fatura/debito-totais/matricula', {
            accessToken,
            tenantId: ligacao.tenantId,
            query: {
                matricula: ligacao.numeroLigacao,
                sequencialResponsavel: ligacao.numeroSequencialResponsavel,
                zonaLigacao: ligacao.zonaLigacao,
            },
        });
        const json = JSON.parse(buffer.toString('utf8'));
        const list = json?.content?.debitos;
        return Array.isArray(list) ? list : [];
    } catch (err) {
        logger.warn({ err, matricula: ligacao.numeroLigacao }, 'Could not fetch open debts from /fatura/debito-totais/matricula');
        return [];
    }
}

async function fetchInvoiceHistoryForLigacao(accessToken, ligacao) {
    const mat = encodeURIComponent(ligacao.numeroLigacao);
    const seq = encodeURIComponent(String(ligacao.numeroSequencialResponsavel ?? 0));
    try {
        const { buffer } = await aegeaRequest(`/fatura/historico-faturas/${mat}/${seq}/TODAS`, {
            accessToken,
            tenantId: ligacao.tenantId,
            query: { pagina: 0, tamanho: 12 },
        });
        const json = JSON.parse(buffer.toString('utf8'));
        const list = json?.content?.content ?? json?.content;
        return Array.isArray(list) ? list : [];
    } catch (err) {
        logger.warn({ err, matricula: ligacao.numeroLigacao }, 'Could not fetch invoice history from /fatura/historico-faturas');
        return [];
    }
}

function normalizeRawInvoiceItem(raw, ligacao) {
    if (!raw || typeof raw !== 'object') return null;

    const rawVal = raw.valorFatura ?? raw.valor ?? raw.valorTotal ?? raw.valorDebito;
    const value = typeof rawVal === 'number'
        ? rawVal
        : (typeof rawVal === 'string' ? parseBrazilianCurrency(rawVal) : null);

    const dueDate = parseDateFlexible(raw.dataVencimento ?? raw.vencimento);

    let referencePeriod = normalizeReferencePeriod(raw.referencia);
    if (!referencePeriod && raw.mesLancamento && raw.anoLancamento) {
        referencePeriod = `${String(raw.mesLancamento).padStart(2, '0')}/${raw.anoLancamento}`;
    }

    const statusStr = String(raw.statusFatura ?? raw.situacao ?? '').trim();
    const statusLower = statusStr.toLowerCase();
    const paid =
        statusLower === 'paga' ||
        statusLower === 'pago' ||
        statusLower === 'quitada' ||
        statusLower === 'quitado' ||
        statusLower === 'pagamento_ok';

    const refParts = referencePeriod ? referencePeriod.split('/') : [];
    const mesLancamento = Number(raw.mesLancamento || refParts[0] || 0) || null;
    const anoLancamento = Number(raw.anoLancamento || refParts[1] || 0) || null;

    return {
        numeroAviso: raw.numeroAviso ?? null,
        numeroEmissao: raw.numeroEmissao ?? null,
        codigoTributo: raw.codigoTributo ?? null,
        zonaLigacao: raw.zonaLigacao ?? ligacao?.zonaLigacao ?? 0,
        mesLancamento,
        anoLancamento,
        value: Number.isFinite(value) ? value : null,
        dueDate,
        referencePeriod,
        statusFatura: statusStr,
        paid,
        pixCode: String(raw.codigoPIX ?? raw.codigoPix ?? raw.pix ?? '').trim(),
        barcode: String(raw.codigoBarrasDigitavel ?? raw.codigoBarras ?? raw.linhaDigitavel ?? '').trim(),
    };
}

function mergeOpenAndHistoryItems(openList, historyList, ligacao) {
    const byKey = new Map();

    const addItem = (raw, isFromOpenEndpoint) => {
        const norm = normalizeRawInvoiceItem(raw, ligacao);
        if (!norm || norm.value === null) return;
        if (isFromOpenEndpoint) {
            norm.paid = false;
        }
        const key = norm.numeroAviso ? `aviso:${norm.numeroAviso}` : `ref:${norm.referencePeriod || norm.dueDate?.toISOString()}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, norm);
        } else {
            byKey.set(key, {
                ...existing,
                ...norm,
                zonaLigacao: norm.zonaLigacao || existing.zonaLigacao,
                pixCode: norm.pixCode || existing.pixCode,
                barcode: norm.barcode || existing.barcode,
                paid: isFromOpenEndpoint ? false : (existing.paid && norm.paid),
            });
        }
    };

    for (const item of openList) addItem(item, true);
    for (const item of historyList) addItem(item, false);

    return Array.from(byKey.values()).sort((a, b) => {
        const aKey = periodSortValue(a.referencePeriod, a.dueDate);
        const bKey = periodSortValue(b.referencePeriod, b.dueDate);
        return bKey - aKey;
    });
}

function periodSortValue(referencePeriod, dueDate) {
    if (referencePeriod) {
        const [m, y] = referencePeriod.split('/').map(Number);
        if (m && y) return y * 12 + m;
    }
    if (dueDate instanceof Date && !Number.isNaN(dueDate.getTime())) {
        return dueDate.getFullYear() * 12 + (dueDate.getMonth() + 1);
    }
    return 0;
}

function findInvoiceForPeriod(items, period) {
    if (!period || typeof period.month !== 'number' || typeof period.year !== 'number') {
        return items[0] || null;
    }
    const targetRef = `${String(period.month + 1).padStart(2, '0')}/${period.year}`;

    const exactRef = items.find(inv => inv.referencePeriod === targetRef);
    if (exactRef) return exactRef;

    return items.find(inv =>
        !inv.referencePeriod &&
        inv.dueDate instanceof Date &&
        !Number.isNaN(inv.dueDate.getTime()) &&
        inv.dueDate.getMonth() === period.month &&
        inv.dueDate.getFullYear() === period.year
    ) || null;
}

async function materializeInvoiceWithPdf(item, ligacao) {
    const cacheKey = `${ligacao.numeroLigacao}:${item.numeroAviso || item.referencePeriod}:${item.paid ? 'paid' : 'open'}`;
    const cached = _materializedPdfCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < SNAPSHOT_TTL_MS) {
        return cached.record;
    }

    const accessToken = await corsanAuth.getValidAccessToken();
    let pixCode = item.pixCode || '';
    const barcode = item.barcode || '';

    // Request PIX code generation for open invoices if not already populated
    if (!item.paid && !pixCode && item.numeroAviso && item.anoLancamento) {
        try {
            const { buffer } = await aegeaRequest('/fatura/codigo-pix', {
                method: 'POST',
                accessToken,
                tenantId: ligacao.tenantId,
                body: {
                    matricula: Number(ligacao.numeroLigacao) || ligacao.numeroLigacao,
                    zonaLigacao: item.zonaLigacao ?? ligacao.zonaLigacao ?? 0,
                    anoLancamento: item.anoLancamento,
                    numeroAviso: item.numeroAviso,
                    numeroEmissao: item.numeroEmissao ?? 1,
                    notaFiscal: {
                        codigoTributo: item.codigoTributo ?? 0,
                        codigoBarras: barcode,
                    },
                },
            });
            const pixJson = JSON.parse(buffer.toString('utf8'));
            pixCode = String(pixJson?.content?.codigoPix || pixJson?.codigoPix || '').trim();
        } catch (err) {
            logger.debug({ err, numeroAviso: item.numeroAviso }, 'Optional PIX generation call did not return PIX code');
        }
    }

    let attachmentFilename = '';
    let pdfFields = null;

    if (item.numeroAviso && item.anoLancamento && item.mesLancamento) {
        const downloadEndpoint = item.paid ? '/fatura/quitada/download' : '/fatura/segunda-via/download';
        try {
            const { buffer } = await aegeaRequest(downloadEndpoint, {
                accessToken,
                tenantId: ligacao.tenantId,
                query: {
                    matricula: ligacao.numeroLigacao,
                    zonaLigacao: item.zonaLigacao ?? ligacao.zonaLigacao ?? 0,
                    numeroAviso: item.numeroAviso,
                    anoLancamento: item.anoLancamento,
                    mesLancamento: item.mesLancamento,
                },
            });
            const pdfBuffer = extractPDFBufferFromApiBody(buffer);
            if (pdfBuffer) {
                const persisted = await persistPDFBuffer(pdfBuffer);
                attachmentFilename = persisted.filename;
                try {
                    const pdfData = await (_parsePDFBufferFn || parsePDFBuffer)(persisted.buffer);
                    pdfFields = extractInvoiceFieldsFromPDF(pdfData);
                } catch (parseErr) {
                    logger.debug({ err: parseErr }, 'PDF saved; using structured API metadata for invoice fields');
                }
            }
        } catch (err) {
            logger.warn({ err, endpoint: downloadEndpoint, numeroAviso: item.numeroAviso }, 'Failed to download CORSAN PDF; keeping API invoice values');
        }
    }

    const record = {
        dueDate: item.dueDate ?? pdfFields?.dueDate ?? null,
        value: item.value ?? pdfFields?.value ?? null,
        referencePeriod: item.referencePeriod ?? pdfFields?.referencePeriod ?? null,
        attachmentFilename,
        pixCode: pixCode || pdfFields?.pixCode || '',
        barcode: barcode || pdfFields?.barcode || '',
        paid: Boolean(item.paid),
    };

    if (record.value === null || !Number.isFinite(record.value)) {
        return null;
    }

    _materializedPdfCache.set(cacheKey, { timestamp: Date.now(), record });
    logger.info(
        { referencePeriod: record.referencePeriod, paid: record.paid, hasPdf: Boolean(attachmentFilename) },
        'CORSAN invoice fetched via authenticated API'
    );
    return record;
}

// ---------------------------------------------------------------------------
// Date, Reference Period & PDF Helpers
// ---------------------------------------------------------------------------

function parseDateFlexible(raw) {
    if (!raw) return null;
    if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
    const str = String(raw).trim();
    const brMatch = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (brMatch) {
        return new Date(Number(brMatch[3]), Number(brMatch[2]) - 1, Number(brMatch[1]));
    }
    const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) {
        return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    }
    const parsed = new Date(str);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeReferencePeriod(raw) {
    if (!raw) return null;
    const str = String(raw).trim();

    const mmYYYY = str.match(/\b(0?[1-9]|1[0-2])\/(20\d{2})\b/);
    if (mmYYYY) return `${mmYYYY[1].padStart(2, '0')}/${mmYYYY[2]}`;

    const yyyyMM = str.match(/\b(20\d{2})[-/](0?[1-9]|1[0-2])\b/);
    if (yyyyMM) return `${yyyyMM[2].padStart(2, '0')}/${yyyyMM[1]}`;

    const wordMatch = str.match(/\b([A-Za-zÀ-ÿ]{3,12})\s*[/\s-]+\s*(\d{2}|\d{4})\b/);
    if (wordMatch) {
        const monthNum = MONTH_MAP[wordMatch[1].toLowerCase()];
        if (monthNum) {
            const yr = wordMatch[2].length === 2 ? `20${wordMatch[2]}` : wordMatch[2];
            return `${monthNum}/${yr}`;
        }
    }
    return null;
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

function extractPDFBufferFromApiBody(body) {
    try {
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
            const bodyBuffer = Buffer.from(body);
            if (bodyBuffer.toString('ascii', 0, 5).startsWith('%PDF')) return bodyBuffer;
            body = bodyBuffer.toString('utf8');
        }

        const json = JSON.parse(body);
        const rawEncoded =
            json.content?.bytes ||
            json.content?.arquivo ||
            (typeof json.content === 'string' ? json.content : null) ||
            json.dados?.arquivo ||
            json.dados?.bytes ||
            json.bytes ||
            json.arquivo ||
            json.pdf ||
            json.base64;

        if (!rawEncoded) return null;

        const pdfData = Buffer.isBuffer(rawEncoded)
            ? rawEncoded
            : Buffer.from(String(rawEncoded).replace(/\s+/g, ''), 'base64');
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

function extractInvoiceFieldsFromPDF(pdfData) {
    let value;
    try {
        value = extractTotalFromPDF(pdfData);
    } catch {
        value = null;
    }
    const dueDate = extractDueDateFromPDF(pdfData);
    const referencePeriod = extractReferencePeriodFromPDF(pdfData);
    const { pixCode, barcode } = extractPaymentCodesFromPDF(pdfData);
    return { value, dueDate, referencePeriod, pixCode, barcode };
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
                if (match) return parseDDMMYYYY(match[1]);
            }
        }
    }

    for (const page of pdfData.Pages) {
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('venc.')) {
                const match = decoded.match(dateRegex);
                if (match) return parseDDMMYYYY(match[1]);
            }
        }
    }

    for (const page of pdfData.Pages) {
        let vencItem = null;
        for (const text of page.Texts) {
            const decoded = decodeText(text.R[0].T);
            if (decoded.toLowerCase().includes('vencimento')) vencItem = text;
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
            const match = decodeText(candidate.R[0].T).match(dateRegex);
            if (match) return parseDDMMYYYY(match[1]);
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
                const norm = normalizeReferencePeriod(decoded);
                if (norm) return norm;
                refY = text.y;
            }
        }
        if (refY !== null) {
            const candidates = page.Texts.filter(t => Math.abs(t.y - refY) < 15);
            for (const candidate of candidates) {
                const norm = normalizeReferencePeriod(decodeText(candidate.R[0].T));
                if (norm) return norm;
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
    if (pixMatch) pixCode = pixMatch[1].trim();

    const barcodeMatch = joined.match(/\b(\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d|\d{44,48})\b/);
    if (barcodeMatch) barcode = barcodeMatch[1].replace(/\s+/g, ' ').trim();

    return { pixCode, barcode };
}

function parseDDMMYYYY(str) {
    const [day, month, year] = str.split('/').map(Number);
    return new Date(year, month - 1, day);
}

export {
    fetch,
    testConnector,
    extractPDFBufferFromApiBody,
    extractTotalFromPDF,
    extractDueDateFromPDF,
    extractReferencePeriodFromPDF,
    extractPaymentCodesFromPDF,
    normalizeReferencePeriod,
    parseBrazilianCurrency,
    setParsePDFBuffer,
    clearSessionCache,
    findHTMLPart,
    DOWNLOADS_DIR,
    AEGEA_API_BASE,
};
export default { fetch, testConnector, fetchLinkedMatriculas };
