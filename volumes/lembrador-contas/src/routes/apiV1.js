import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'url';
import db from '../db.js';
import logger from '../util/logger.js';
import asyncHandler from '../util/asyncHandler.js';
import billProcessing from '../util/billProcessing.js';
import emailUtils from '../util/emailUtils.js';
import corsanAuth from '../util/corsanAuth.js';
import { fetchLinkedMatriculas } from '../parser/corsanEmailParser.js';
import { validateExternalApiUrlAsync } from '../util/urlValidator.js';
import { buildBillReport } from '../util/reportService.js';
import { getDatabaseStats } from '../util/backupService.js';
import {
    checkAndNotify,
    dispatchEventNotification,
    sendTestPushNotification,
    resolveEffectivePreferences,
    getDefaultNotificationPreferences,
    sanitizeNotificationPreferences,
    computeNextScheduledPreview,
} from '../util/notificationScheduler.js';
import { parseMultipartRequest, MultipartUploadError } from '../util/multipartParser.js';
import { generateToken } from '../middleware/csrf.js';
import {
    getBillPeriodKey,
    computeClosedPeriods,
    sortPeriodKeys,
    getClosedPeriodsFromDb,
    isPeriodClosedInDb,
    hasClosedPeriodConfirmation,
    buildClosedPeriodError,
} from '../util/periodLock.js';
import {
    PeriodFilterEnum,
    StatusEnum,
    HttpMethodEnum,
    ValueSourceTypeEnum,
    BillTypeEnum,
    PaymentTypeEnum,
    ActiveBillStatusEnum,
    DataParserEnum,
    NotificationReasonEnum,
} from '../enums.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();

const apiLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: 'Muitas tentativas de login. Tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
});

function getCandidateDownloadDirs() {
    const cwdDownloads = path.resolve(process.cwd(), 'downloads');
    const appDownloads = path.resolve(__dirname, '../../downloads');
    return Array.from(new Set([cwdDownloads, appDownloads]));
}

async function findPdfFilePathAsync(filename) {
    if (!filename || typeof filename !== 'string') return null;
    const safeName = path.basename(filename.trim());
    if (!safeName || !safeName.toLowerCase().endsWith('.pdf') || safeName !== filename.trim()) {
        return null;
    }
    for (const dir of getCandidateDownloadDirs()) {
        const candidate = path.join(dir, safeName);
        try {
            const stat = await fs.promises.stat(candidate);
            if (stat.isFile()) {
                return candidate;
            }
        } catch {
            // ignore inaccessible candidate dir
        }
    }
    return null;
}

async function getWritableDownloadsDirAsync() {
    const dir = path.resolve(process.cwd(), 'downloads');
    await fs.promises.mkdir(dir, { recursive: true });
    return dir;
}

async function listAvailablePdfFilesAsync() {
    const found = new Map();
    for (const dir of getCandidateDownloadDirs()) {
        try {
            const files = await fs.promises.readdir(dir);
            await Promise.all(files.map(async (file) => {
                if (!file.toLowerCase().endsWith('.pdf') || found.has(file)) return;
                const full = path.join(dir, file);
                try {
                    const stat = await fs.promises.stat(full);
                    if (stat.isFile() && !found.has(file)) {
                        found.set(file, {
                            filename: file,
                            sizeBytes: stat.size,
                            updatedAt: stat.mtime.toISOString(),
                        });
                    }
                } catch {
                    // ignore unreadable file
                }
            }));
        } catch {
            // ignore missing/inaccessible directory
        }
    }
    return Array.from(found.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function parseNumberInput(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return { valid: true, value: undefined };
    }
    if (typeof raw === 'number') {
        return Number.isFinite(raw) ? { valid: true, value: raw } : { valid: false, value: undefined };
    }
    const str = String(raw).trim().replace(/^R\$\s*/i, '');
    const normalized = str.includes(',') ? str.replace(/\./g, '').replace(',', '.') : str;
    const num = Number(normalized);
    if (!Number.isFinite(num)) {
        return { valid: false, value: undefined };
    }
    return { valid: true, value: num };
}

function isValidObjectId(id) {
    return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id) && /^[a-fA-F0-9]{24}$/.test(id);
}

async function resolveSessionContext(req) {
    const rawPass = process.env.APP_PASSWORD;
    const authRequired = Boolean(rawPass && rawPass !== 'undefined' && rawPass.trim() !== '');
    const sessionAuth = Boolean(req.session?.authenticated);
    const authenticated = !authRequired || sessionAuth;
    const sessionEmail = req.session?.email || '';

    let user = null;
    if (sessionEmail) {
        user = await db.User.findOne({ email: sessionEmail }).lean();
    }

    const isAdmin = !authRequired ? true : Boolean(user?.admin);
    const actorName = user?.name || sessionEmail || 'Admin Local';

    return {
        authRequired,
        authDisabled: !authRequired,
        authenticated,
        user: user
            ? {
                _id: String(user._id),
                name: user.name,
                email: user.email,
                admin: Boolean(user.admin),
                status: user.status || 'ACTIVE',
            }
            : null,
        isAdmin,
        actorName,
    };
}

const requireApiAuth = asyncHandler(async function (req, res, next) {
    const ctx = await resolveSessionContext(req);
    if (!ctx.authenticated) {
        return res.status(401).json({
            error: 'Autenticação necessária.',
            authRequired: true,
        });
    }
    req.apiContext = ctx;
    next();
});

const requireApiAdmin = asyncHandler(async function (req, res, next) {
    const ctx = req.apiContext || await resolveSessionContext(req);
    if (!ctx.authenticated) {
        return res.status(401).json({ error: 'Autenticação necessária.', authRequired: true });
    }
    if (!ctx.isAdmin) {
        return res.status(403).json({ error: 'Apenas administradores podem realizar esta ação.' });
    }
    req.apiContext = ctx;
    next();
});

function normalizeReferencePeriod(refPeriod) {
    if (!refPeriod || typeof refPeriod !== 'string') return '';
    const trimmed = refPeriod.trim();
    const match = /^(\d{1,2})\/(\d{4})$/.exec(trimmed);
    if (!match) return trimmed;
    const month = Number(match[1]);
    const year = Number(match[2]);
    if (month < 1 || month > 12) return trimmed;
    return `${String(month).padStart(2, '0')}/${year}`;
}

function periodToSortKey(refPeriod) {
    if (!refPeriod || typeof refPeriod !== 'string') return 0;
    const parts = refPeriod.trim().split('/');
    if (parts.length !== 2) return 0;
    const month = Number(parts[0]);
    const year = Number(parts[1]);
    if (!month || !year) return 0;
    return year * 12 + (month - 1);
}

function serializeActiveBill(bill, prevValueMap = new Map(), configuredBillsByName = new Map(), availablePdfSet = null) {
    const configured = configuredBillsByName.get((bill.name || '').toLowerCase());
    const attachmentFilename = bill.attachmentFilename || '';
    const hasPdf = Boolean(
        attachmentFilename &&
        availablePdfSet &&
        availablePdfSet.has(path.basename(attachmentFilename.trim()))
    );
    const currentKey = periodToSortKey(bill.referencePeriod);
    const prevKey = `${(bill.name || '').toLowerCase()}::${currentKey - 1}`;
    const prevValue = prevValueMap.has(prevKey) ? prevValueMap.get(prevKey) : null;

    const userIds = (bill.users || [])
        .map(u => (u && typeof u === 'object' && u._id !== undefined ? String(u._id) : String(u || '')))
        .filter(Boolean);

    return {
        _id: String(bill._id || new mongoose.Types.ObjectId()),
        billId: bill.billId ? String(bill.billId) : (configured?._id ? String(configured._id) : null),
        name: bill.name || '',
        company: bill.company || configured?.company || '',
        users: userIds,
        dueDate: bill.dueDate ? new Date(bill.dueDate).toISOString() : null,
        value: bill.value !== undefined && bill.value !== null ? Number(bill.value) : null,
        prevValue,
        icon: bill.icon || configured?.icon || '',
        status: bill.status || 'UNPAID',
        paymentType: bill.paymentType || 'PIX',
        referencePeriod: normalizeReferencePeriod(bill.referencePeriod),
        valueSourceType: bill.valueSourceType || configured?.valueSourceType || 'TABLE',
        attachmentFilename,
        hasPdf,
        pdfUrl: hasPdf ? `/api/active-bills/${String(bill._id)}/pdf` : null,
        pixCode: bill.pixCode || configured?.pixKey || '',
        barcode: bill.barcode || '',
        notes: bill.notes || '',
        paidAt: bill.paidAt ? new Date(bill.paidAt).toISOString() : null,
        paidBy: bill.paidBy || '',
        created_at: bill.created_at || null,
        updated_at: bill.updated_at || null,
    };
}

async function serializeSingleActiveBill(bill) {
    const attachmentFilename = bill?.attachmentFilename || '';
    let availablePdfSet = null;
    if (attachmentFilename) {
        const foundPath = await findPdfFilePathAsync(attachmentFilename);
        if (foundPath) {
            availablePdfSet = new Set([path.basename(foundPath)]);
        }
    }
    return serializeActiveBill(bill, new Map(), new Map(), availablePdfSet);
}

function buildPreviousValueLookup(activeBills) {
    const map = new Map();
    for (const bill of activeBills) {
        if (bill.value === null || bill.value === undefined || Number.isNaN(Number(bill.value))) continue;
        const key = `${(bill.name || '').toLowerCase()}::${periodToSortKey(bill.referencePeriod)}`;
        map.set(key, Number(bill.value));
    }
    return map;
}

// ---------------------------------------------------------------------------
// Public / Session Endpoints
// ---------------------------------------------------------------------------

router.get('/session', asyncHandler(async function (req, res) {
    const ctx = await resolveSessionContext(req);
    const csrfToken = res.locals.csrfToken || generateToken(req, res);
    res.json({
        ...ctx,
        csrfToken,
        vapidPublicKey: process.env.VAPID_PUBLIC_KEY || null,
    });
}));

router.post('/auth/login', apiLoginLimiter, asyncHandler(async function (req, res) {
    const appPassword = process.env.APP_PASSWORD;
    if (!appPassword) {
        const ctx = await resolveSessionContext(req);
        return res.json({ ...ctx, csrfToken: res.locals.csrfToken || generateToken(req, res) });
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    const user = email ? await db.User.findOne({ email }).lean() : null;
    const passwordBuf = Buffer.from(password, 'utf8');
    const expectedBuf = Buffer.from(appPassword, 'utf8');
    const passwordValid = passwordBuf.length === expectedBuf.length && crypto.timingSafeEqual(passwordBuf, expectedBuf);

    if (!user || !passwordValid) {
        return res.status(401).json({ error: 'E-mail ou senha inválidos.' });
    }

    await new Promise((resolve, reject) => {
        req.session.regenerate((err) => (err ? reject(err) : resolve()));
    });

    req.session.authenticated = true;
    req.session.email = user.email;
    req.session.loginMethod = 'explicit';

    await new Promise((resolve, reject) => {
        req.session.save((err) => (err ? reject(err) : resolve()));
    });

    const csrfToken = generateToken(req, res);
    const ctx = await resolveSessionContext(req);
    res.json({
        ...ctx,
        csrfToken,
        vapidPublicKey: process.env.VAPID_PUBLIC_KEY || null,
    });
}));

router.post('/auth/logout', function (req, res) {
    if (!req.session) {
        return res.json({ ok: true });
    }
    req.session.authenticated = false;
    delete req.session.email;
    delete req.session.loginMethod;
    req.session.save(() => {
        res.json({ ok: true });
    });
});

// ---------------------------------------------------------------------------
// Authenticated Routes
// ---------------------------------------------------------------------------
router.use(requireApiAuth);

router.get('/notifications/push/public_key', asyncHandler(async function (req, res) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    if (!vapidPublicKey) {
        return res.status(503).json({ error: 'Push notifications not configured (VAPID_PUBLIC_KEY missing)' });
    }
    return res.status(200).json({
        publicKey: vapidPublicKey,
        csrfToken: res.locals.csrfToken || generateToken(req, res),
    });
}));

router.post('/notifications/push/register', asyncHandler(async function (req, res) {
    const subscription = req.body?.subscription;
    if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
        return res.status(400).json({ error: 'Invalid subscription object' });
    }
    const ctx = req.apiContext;
    const userId = ctx.user?._id || null;
    const label = typeof req.body?.deviceLabel === 'string' ? req.body.deviceLabel.trim().slice(0, 80) : '';
    const existing = await db.PushNotificationSubscription.find({ endpoint: subscription.endpoint }).lean();
    if (!existing?.length) {
        const subDoc = new db.PushNotificationSubscription({
            endpoint: subscription.endpoint,
            keys: subscription.keys,
            userId,
            userEmail: ctx.user?.email || '',
            deviceLabel: label || 'Navegador / Dispositivo',
            enabled: true,
        });
        await subDoc.save();
    } else if (typeof db.PushNotificationSubscription.findOneAndUpdate === 'function') {
        const updates = { keys: subscription.keys, enabled: true, updated_at: new Date() };
        if (userId) updates.userId = userId;
        if (ctx.user?.email) updates.userEmail = ctx.user.email;
        if (label) updates.deviceLabel = label;
        await db.PushNotificationSubscription.findOneAndUpdate({ endpoint: subscription.endpoint }, { $set: updates });
    }
    return res.status(201).json({ ok: true });
}));

router.post('/notifications/push/send', requireApiAdmin, asyncHandler(async function (_req, res) {
    const reminderDays = parseInt(process.env.REMINDER_DAYS || '3', 10);
    await checkAndNotify(db, reminderDays, { force: true });
    return res.status(201).json({ ok: true });
}));

router.get('/bootstrap', asyncHandler(async function (req, res) {
    const [activeBillsRaw, usersRaw, billsRaw, tablesRaw, emailsRaw, apisRaw, availablePdfFiles] = await Promise.all([
        db.ActiveBill.find({}).lean(),
        db.User.find({}).lean(),
        db.Bill.find({}).lean(),
        db.Table.find({}).lean(),
        db.Email.find({}).lean(),
        db.API.find({}).lean(),
        listAvailablePdfFilesAsync(),
    ]);

    const configuredBillsByName = new Map();
    for (const b of billsRaw) {
        if (b?.name) configuredBillsByName.set(b.name.toLowerCase(), b);
    }

    const availablePdfSet = new Set(availablePdfFiles.map(f => f.filename));
    const prevValueMap = buildPreviousValueLookup(activeBillsRaw);
    const activeBills = activeBillsRaw.map(b => serializeActiveBill(b, prevValueMap, configuredBillsByName, availablePdfSet));
    const closedPeriods = sortPeriodKeys(computeClosedPeriods(activeBillsRaw));

    const assignedUserIds = new Set();
    for (const b of billsRaw) {
        for (const u of b.users || []) {
            if (u) assignedUserIds.add(String(u._id || u));
        }
    }
    for (const b of activeBillsRaw) {
        for (const u of b.users || []) {
            if (u) assignedUserIds.add(String(u._id || u));
        }
    }

    const users = usersRaw
        .map(u => ({
            _id: String(u._id),
            name: u.name || '',
            email: u.email || '',
            admin: Boolean(u.admin),
            status: u.status || 'ACTIVE',
            hasAssignedBills: assignedUserIds.has(String(u._id)),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

    const bills = billsRaw
        .map(b => ({
            _id: String(b._id),
            name: b.name || '',
            company: b.company || '',
            type: b.type || 'RECURRENT_SERVICE',
            valueSourceType: b.valueSourceType || 'TABLE',
            valueSourceId: b.valueSourceId || '',
            dueDay: b.dueDay || 1,
            icon: b.icon || '',
            pixKey: b.pixKey || '',
            category: b.category || '',
            paymentType: b.paymentType || 'PIX',
            status: b.status || 'ACTIVE',
            users: (b.users || []).map(u => String(u._id || u)).filter(Boolean),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));

    let maxUpdatedMs = 0;
    for (const b of activeBillsRaw) {
        if (b.updated_at) {
            const ms = b.updated_at instanceof Date ? b.updated_at.getTime() : new Date(b.updated_at).getTime();
            if (ms > maxUpdatedMs) maxUpdatedMs = ms;
        }
    }
    const lastUpdate = maxUpdatedMs > 0 ? new Date(maxUpdatedMs).toISOString() : null;

    res.json({
        session: req.apiContext,
        activeBills,
        closedPeriods,
        users,
        bills,
        sources: {
            tables: tablesRaw.map(t => ({ ...t, _id: String(t._id) })).sort((a, b) => (a.name || '').localeCompare(b.name || '')),
            emails: emailsRaw
                .map(e => ({
                    ...e,
                    _id: String(e._id),
                    cpf: req.apiContext.isAdmin ? (e.cpf || '') : '',
                    matricula: req.apiContext.isAdmin ? (e.matricula || '') : '',
                }))
                .sort((a, b) => (a.address || '').localeCompare(b.address || '')),
            apis: apisRaw.map(a => ({ ...a, _id: String(a._id) })).sort((a, b) => (a.name || '').localeCompare(b.name || '')),
            availablePdfs: req.apiContext.isAdmin ? availablePdfFiles : [],
            corsanOAuth: req.apiContext.isAdmin
                ? await corsanAuth.getOAuthStatus()
                : { connected: false, expiresAt: null, updatedAt: null },
        },
        enums: {
            periodFilter: PeriodFilterEnum,
            status: StatusEnum,
            httpMethod: HttpMethodEnum,
            valueSourceType: ValueSourceTypeEnum,
            billType: BillTypeEnum,
            paymentType: PaymentTypeEnum,
            activeBillStatus: ActiveBillStatusEnum,
            dataParser: DataParserEnum,
        },
        lastUpdate,
    });
}));

// ---------------------------------------------------------------------------
// Active Bills (Wallet Monthly Feed, 1-Click Pay, Guided Batch Pay, PDF & PIX)
// ---------------------------------------------------------------------------

router.post('/active-bills', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    if (!name) {
        return res.status(400).json({ error: 'O nome da fatura é obrigatório.' });
    }
    const parsedValue = parseNumberInput(req.body?.value);
    if (!parsedValue.valid) {
        return res.status(400).json({ error: 'Valor monetário inválido.' });
    }

    const now = new Date();
    const defaultPeriod = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
    const status = ['PAID', 'UNPAID', 'ERROR'].includes(req.body?.status) ? req.body.status : 'UNPAID';
    const users = Array.isArray(req.body?.users) ? req.body.users : (req.body?.users ? [req.body.users] : []);
    const dueDate = req.body?.dueDate ? new Date(req.body.dueDate) : now;
    const referencePeriod = normalizeReferencePeriod(String(req.body?.referencePeriod || defaultPeriod));
    const targetPeriod = getBillPeriodKey({ dueDate, referencePeriod });

    if (targetPeriod && await isPeriodClosedInDb(targetPeriod)) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError([targetPeriod]));
        }
        logger.info({ period: targetPeriod, actor: req.apiContext.actorName, action: 'create_active_bill' }, 'Admin confirmed edit on closed period');
    }

    const doc = new db.ActiveBill({
        users,
        name,
        company: String(req.body?.company || '').trim(),
        dueDate,
        value: parsedValue.value,
        icon: String(req.body?.icon || '').trim(),
        status,
        paymentType: ['PIX', 'DINHEIRO'].includes(req.body?.paymentType) ? req.body.paymentType : 'PIX',
        referencePeriod,
        pixCode: String(req.body?.pixCode || '').trim(),
        barcode: String(req.body?.barcode || '').trim(),
        notes: String(req.body?.notes || '').trim(),
        attachmentFilename: req.body?.attachmentFilename ? path.basename(String(req.body.attachmentFilename)) : '',
        paidAt: status === 'PAID' ? now : null,
        paidBy: status === 'PAID' ? req.apiContext.actorName : '',
    });

    const saved = await doc.save();
    const periodClosed = targetPeriod ? await isPeriodClosedInDb(targetPeriod) : false;
    res.status(201).json({ activeBill: await serializeSingleActiveBill(saved), periodClosed, period: targetPeriod });
}));

router.patch('/active-bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }

    const existing = await db.ActiveBill.findById(id).lean();
    if (!existing) {
        return res.status(404).json({ error: 'Fatura não encontrada.' });
    }

    const updates = { updated_at: new Date() };

    if (req.body.name !== undefined) {
        const name = String(req.body.name).trim();
        if (!name) return res.status(400).json({ error: 'Nome não pode ficar vazio.' });
        updates.name = name;
    }
    if (req.body.company !== undefined) updates.company = String(req.body.company).trim();
    if (req.body.dueDate !== undefined) updates.dueDate = req.body.dueDate ? new Date(req.body.dueDate) : null;
    if (req.body.value !== undefined) {
        const parsed = parseNumberInput(req.body.value);
        if (!parsed.valid) return res.status(400).json({ error: 'Valor inválido.' });
        updates.value = parsed.value;
    }
    if (req.body.users !== undefined) {
        updates.users = Array.isArray(req.body.users) ? req.body.users : [req.body.users].filter(Boolean);
    }
    if (req.body.paymentType !== undefined && ['PIX', 'DINHEIRO'].includes(req.body.paymentType)) {
        updates.paymentType = req.body.paymentType;
    }
    if (req.body.referencePeriod !== undefined) {
        updates.referencePeriod = normalizeReferencePeriod(String(req.body.referencePeriod));
    }
    if (req.body.pixCode !== undefined) updates.pixCode = String(req.body.pixCode).trim();
    if (req.body.barcode !== undefined) updates.barcode = String(req.body.barcode).trim();
    if (req.body.notes !== undefined) updates.notes = String(req.body.notes).trim();
    if (req.body.icon !== undefined) updates.icon = String(req.body.icon).trim();
    if (req.body.attachmentFilename !== undefined) {
        updates.attachmentFilename = req.body.attachmentFilename ? path.basename(String(req.body.attachmentFilename)) : '';
    }

    if (req.body.status !== undefined && ['PAID', 'UNPAID', 'ERROR'].includes(req.body.status)) {
        updates.status = req.body.status;
        if (req.body.status === 'PAID' && existing.status !== 'PAID') {
            updates.paidAt = new Date();
            updates.paidBy = req.apiContext.actorName;
        } else if (req.body.status !== 'PAID') {
            updates.paidAt = null;
            updates.paidBy = '';
        }
    }

    const existingPeriod = getBillPeriodKey(existing);
    const targetPeriod = getBillPeriodKey({
        dueDate: updates.dueDate !== undefined ? updates.dueDate : existing.dueDate,
        referencePeriod: updates.referencePeriod !== undefined ? updates.referencePeriod : existing.referencePeriod,
    });
    const closedSet = await getClosedPeriodsFromDb();
    const affectedClosed = [existingPeriod, targetPeriod].filter(p => p && closedSet.has(p));
    if (affectedClosed.length > 0) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError(affectedClosed));
        }
        logger.info({ periods: affectedClosed, billId: id, actor: req.apiContext.actorName, action: 'update_active_bill' }, 'Admin confirmed edit on closed period');
    }

    const updated = await db.ActiveBill.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    const periodClosed = targetPeriod ? await isPeriodClosedInDb(targetPeriod) : false;
    res.json({
        activeBill: await serializeSingleActiveBill(updated || { ...existing, ...updates, _id: id }),
        periodClosed,
        period: targetPeriod,
    });
}));

router.post('/active-bills/:id/toggle-paid', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }

    const existing = await db.ActiveBill.findById(id).lean();
    if (!existing) {
        return res.status(404).json({ error: 'Fatura não encontrada.' });
    }

    const existingPeriod = getBillPeriodKey(existing);
    if (existingPeriod && await isPeriodClosedInDb(existingPeriod)) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError([existingPeriod]));
        }
        logger.info({ period: existingPeriod, billId: id, actor: req.apiContext.actorName, action: 'toggle_paid' }, 'Admin confirmed edit on closed period');
    }

    const targetPaid = typeof req.body?.paid === 'boolean' ? req.body.paid : existing.status !== 'PAID';
    const now = new Date();
    const updates = targetPaid
        ? {
            status: 'PAID',
            paidAt: now,
            paidBy: req.apiContext.actorName,
            updated_at: now,
        }
        : {
            status: 'UNPAID',
            paidAt: null,
            paidBy: '',
            updated_at: now,
        };

    const updated = await db.ActiveBill.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    const periodClosed = existingPeriod ? await isPeriodClosedInDb(existingPeriod) : false;
    const finalBill = updated || { ...existing, ...updates, _id: id };

    // Fire-and-forget real-time notifications for shared bill status & period completion
    const billUsers = Array.isArray(finalBill.users) ? finalBill.users : [];
    if (billUsers.length > 1) {
        const actorName = req.apiContext.actorName || 'Alguém';
        const actionText = targetPaid ? 'marcou como paga' : 'reabriu como pendente';
        dispatchEventNotification(db, {
            type: 'SHARED_BILL_PAID',
            title: targetPaid ? 'Conta compartilhada paga' : 'Conta compartilhada reaberta',
            body: `${actorName} ${actionText} a conta "${finalBill.name}".`,
            bill: finalBill,
            actorUserId: req.apiContext.user?._id || null,
            url: '/carteira',
        }).catch(() => {});
    }
    if (targetPaid && periodClosed && existingPeriod) {
        dispatchEventNotification(db, {
            type: 'PERIOD_CLOSED',
            title: 'Todas as contas do mês foram quitadas!',
            body: `O período ${existingPeriod} está 100% pago.`,
            bill: finalBill,
            url: '/relatorios',
        }).catch(() => {});
    }

    res.json({
        activeBill: await serializeSingleActiveBill(finalBill),
        periodClosed,
        period: existingPeriod,
    });
}));

router.post('/active-bills/pay-batch', requireApiAdmin, asyncHandler(async function (req, res) {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(isValidObjectId) : [];
    if (ids.length === 0) {
        return res.status(400).json({ error: 'Selecione ao menos uma fatura válida.' });
    }

    const allBills = await db.ActiveBill.find({}).lean();
    const closedSet = computeClosedPeriods(allBills);
    const idSet = new Set(ids.map(String));
    const affectedClosed = allBills
        .filter(b => idSet.has(String(b._id)))
        .map(b => getBillPeriodKey(b))
        .filter(p => p && closedSet.has(p));

    if (affectedClosed.length > 0) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError(affectedClosed));
        }
        logger.info({ periods: affectedClosed, actor: req.apiContext.actorName, action: 'pay_batch' }, 'Admin confirmed edit on closed period');
    }

    const now = new Date();
    const results = await Promise.all(ids.map((id) =>
        db.ActiveBill.findOneAndUpdate(
            { _id: id },
            {
                $set: {
                    status: 'PAID',
                    paidAt: now,
                    paidBy: req.apiContext.actorName,
                    updated_at: now,
                },
            },
            { new: true }
        )
    ));
    const updatedDocs = results.filter(Boolean);
    const hasAnyAttachment = updatedDocs.some(doc => Boolean(doc.attachmentFilename));
    const availablePdfSet = hasAnyAttachment
        ? new Set((await listAvailablePdfFilesAsync()).map(f => f.filename))
        : null;
    const updatedBills = updatedDocs.map(updated => serializeActiveBill(updated, new Map(), new Map(), availablePdfSet));
    const closedPeriods = sortPeriodKeys(await getClosedPeriodsFromDb());

    res.json({ updatedCount: updatedBills.length, activeBills: updatedBills, closedPeriods });
}));

router.delete('/active-bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }
    const existing = await db.ActiveBill.findById(id).lean();
    if (existing) {
        const existingPeriod = getBillPeriodKey(existing);
        if (existingPeriod && await isPeriodClosedInDb(existingPeriod)) {
            if (!hasClosedPeriodConfirmation(req)) {
                return res.status(423).json(buildClosedPeriodError([existingPeriod]));
            }
            logger.info({ period: existingPeriod, billId: id, actor: req.apiContext.actorName, action: 'delete_active_bill' }, 'Admin confirmed edit on closed period');
        }
    }
    await db.ActiveBill.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.get('/active-bills/:id/pdf', asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }
    const bill = await db.ActiveBill.findById(id).lean();
    if (!bill || !bill.attachmentFilename) {
        return res.status(404).json({ error: 'Nenhum PDF anexado a esta fatura.' });
    }

    const filePath = await findPdfFilePathAsync(bill.attachmentFilename);
    if (!filePath) {
        return res.status(404).json({ error: 'Arquivo PDF não encontrado no servidor.' });
    }

    const safeName = path.basename(filePath);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
        if (!res.headersSent) {
            res.status(404).json({ error: 'Arquivo PDF não encontrado no servidor.' });
        } else {
            res.destroy();
        }
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
}));

router.post('/active-bills/:id/pdf', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }
    const bill = await db.ActiveBill.findById(id).lean();
    if (!bill) {
        return res.status(404).json({ error: 'Fatura não encontrada.' });
    }

    const billPeriod = getBillPeriodKey(bill);
    if (billPeriod && await isPeriodClosedInDb(billPeriod)) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError([billPeriod]));
        }
        logger.info({ period: billPeriod, billId: id, actor: req.apiContext.actorName, action: 'upload_pdf' }, 'Admin confirmed edit on closed period');
    }

    let parsedUpload;
    try {
        parsedUpload = await parseMultipartRequest(req);
    } catch (err) {
        if (err instanceof MultipartUploadError) {
            return res.status(err.status).json({ error: err.message });
        }
        throw err;
    }

    const uploaded = parsedUpload.files?.pdfFile || Object.values(parsedUpload.files || {})[0];
    if (!uploaded || !uploaded.data || uploaded.data.length < 5) {
        return res.status(400).json({ error: 'Envie um arquivo PDF válido.' });
    }

    if (!uploaded.data.subarray(0, 5).toString('ascii').startsWith('%PDF')) {
        return res.status(400).json({ error: 'O arquivo enviado não é um PDF válido.' });
    }

    const slug = String(bill.name || 'fatura')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'fatura';
    const filename = `${slug}_${Date.now()}.pdf`;
    const targetDir = await getWritableDownloadsDirAsync();
    await fs.promises.writeFile(path.join(targetDir, filename), uploaded.data);

    const updated = await db.ActiveBill.findOneAndUpdate(
        { _id: id },
        { $set: { attachmentFilename: filename, updated_at: new Date() } },
        { new: true }
    );

    res.status(201).json({
        activeBill: serializeActiveBill(updated || { ...bill, attachmentFilename: filename }, new Map(), new Map(), new Set([filename])),
        filename,
    });
}));

// ---------------------------------------------------------------------------
// Live Sync (POST + SSE Stream)
// ---------------------------------------------------------------------------

router.post('/sync', requireApiAdmin, asyncHandler(async function (req, res) {
    const bills = await db.Bill.find({ status: { $ne: 'INACTIVE' } }).lean();
    const activeBillsToRun = Array.isArray(bills) ? bills.filter(b => !b.status || b.status === 'ACTIVE') : [];
    const periodsParam = req.body?.periods ? JSON.stringify(req.body.periods) : req.query.periods;
    const allowClosedPeriods = hasClosedPeriodConfirmation(req);
    const result = await billProcessing.processBills(activeBillsToRun, periodsParam, null, { allowClosedPeriods });
    if (result?.skipped) {
        return res.status(409).json({ error: 'Sincronização já está em andamento.' });
    }
    if (result?.processedCount > 0) {
        dispatchEventNotification(db, {
            type: 'BILL_SYNCED',
            title: 'Contas sincronizadas',
            body: `${result.processedCount} ${result.processedCount === 1 ? 'fatura foi atualizada' : 'faturas foram atualizadas'} na sincronização.`,
            url: '/carteira',
        }).catch(() => {});
    }
    res.json({
        success: true,
        processedCount: result.processedCount || 0,
        skippedClosedCount: result.skippedClosedCount || 0,
        skippedClosedPeriods: result.skippedClosedPeriods || [],
    });
}));

router.get('/sync/stream', requireApiAdmin, asyncHandler(async function (req, res) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const sendEvent = (payload) => {
        if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
    };

    const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
    }, 15000);
    try {
        const allBills = await db.Bill.find({}).lean();
        const activeBillsToRun = (Array.isArray(allBills) ? allBills : []).filter(b => !b.status || b.status === 'ACTIVE');
        const allowClosedPeriods = hasClosedPeriodConfirmation(req);
        const result = await billProcessing.processBills(activeBillsToRun, req.query.periods, (event) => {
            sendEvent(event);
        }, { allowClosedPeriods });
        if (result?.skipped) {
            sendEvent({ stage: 'error', message: 'Sincronização já está em andamento.' });
        } else if (result?.processedCount > 0) {
            dispatchEventNotification(db, {
                type: 'BILL_SYNCED',
                title: 'Contas sincronizadas',
                body: `${result.processedCount} ${result.processedCount === 1 ? 'fatura foi atualizada' : 'faturas foram atualizadas'} na sincronização.`,
                url: '/carteira',
            }).catch(() => {});
        }
    } catch (err) {
        logger.error({ err }, 'SSE bill sync failed');
        dispatchEventNotification(db, {
            type: 'SYNC_FAILED',
            title: 'Falha na sincronização de contas',
            body: err.message || 'Ocorreu um erro durante a sincronização automática.',
            url: '/catalogo',
        }).catch(() => {});
        sendEvent({ stage: 'error', message: err.message || 'Falha durante a sincronização.' });
    } finally {
        clearInterval(heartbeat);
        if (!res.writableEnded) {
            res.end();
        }
    }
}));

// ---------------------------------------------------------------------------
// Configured Bills Catalog CRUD
// ---------------------------------------------------------------------------

router.post('/bills', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    const company = String(req.body?.company || '').trim();
    const dueDay = parseInt(req.body?.dueDay, 10);
    const valueSourceType = req.body?.valueSourceType;
    const valueSourceId = String(req.body?.valueSourceId || '').trim();

    if (!name || !company) {
        return res.status(400).json({ error: 'Nome e empresa são obrigatórios.' });
    }
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
        return res.status(400).json({ error: 'Dia de vencimento deve estar entre 1 e 31.' });
    }
    if (!['TABLE', 'EMAIL', 'API'].includes(valueSourceType) || !valueSourceId) {
        return res.status(400).json({ error: 'Selecione uma fonte de dados válida.' });
    }

    const users = Array.isArray(req.body?.users) ? req.body.users : (req.body?.users ? [req.body.users] : []);
    const bill = new db.Bill({
        users,
        name,
        company,
        dueDay,
        type: ['RECURRENT_SERVICE', 'PURCHASE'].includes(req.body?.type) ? req.body.type : 'RECURRENT_SERVICE',
        valueSourceType,
        valueSourceId,
        paymentType: ['PIX', 'DINHEIRO'].includes(req.body?.paymentType) ? req.body.paymentType : 'PIX',
        icon: String(req.body?.icon || '').trim(),
        pixKey: String(req.body?.pixKey || '').trim(),
        category: String(req.body?.category || '').trim(),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    });

    const saved = await bill.save();
    res.status(201).json({ bill: saved });
}));

router.put('/bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const name = String(req.body?.name || '').trim();
    const company = String(req.body?.company || '').trim();
    const dueDay = parseInt(req.body?.dueDay, 10);
    if (!name || !company || !Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
        return res.status(400).json({ error: 'Preencha nome, empresa e dia de vencimento (1–31).' });
    }

    const updates = {
        users: Array.isArray(req.body?.users) ? req.body.users : [],
        name,
        company,
        dueDay,
        type: ['RECURRENT_SERVICE', 'PURCHASE'].includes(req.body?.type) ? req.body.type : 'RECURRENT_SERVICE',
        valueSourceType: ['TABLE', 'EMAIL', 'API'].includes(req.body?.valueSourceType) ? req.body.valueSourceType : 'TABLE',
        valueSourceId: String(req.body?.valueSourceId || '').trim(),
        paymentType: ['PIX', 'DINHEIRO'].includes(req.body?.paymentType) ? req.body.paymentType : 'PIX',
        icon: String(req.body?.icon || '').trim(),
        pixKey: String(req.body?.pixKey || '').trim(),
        category: String(req.body?.category || '').trim(),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
        updated_at: new Date(),
    };

    const updated = await db.Bill.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ bill: updated || { _id: id, ...updates } });
}));

router.delete('/bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.Bill.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

// ---------------------------------------------------------------------------
// Residents / Users CRUD
// ---------------------------------------------------------------------------

router.post('/users', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Informe nome e um e-mail válido.' });
    }
    const admin = Boolean(req.body?.admin === true || req.body?.admin === 'true');
    const user = new db.User({ name, email, admin, status: 'ACTIVE' });
    const saved = await user.save();
    res.status(201).json({ user: saved });
}));

router.put('/users/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Informe nome e um e-mail válido.' });
    }

    const updates = {
        name,
        email,
        admin: Boolean(req.body?.admin === true || req.body?.admin === 'true'),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
        updated_at: new Date(),
    };
    const updated = await db.User.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true, runValidators: true });
    res.json({ user: updated || { _id: id, ...updates } });
}));

router.delete('/users/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const mongoUserId = new mongoose.Types.ObjectId(id);
    const [bills, activeBills] = await Promise.all([
        db.Bill.find({ users: mongoUserId }).lean(),
        db.ActiveBill.find({ users: mongoUserId }).lean(),
    ]);

    const hasUser = (arr) => (arr || []).some(u => String(u?._id || u) === id);
    const assignedBills = bills.filter(b => hasUser(b.users));
    const assignedActive = activeBills.filter(b => hasUser(b.users));

    if (assignedBills.length > 0 || assignedActive.length > 0) {
        return res.status(409).json({
            error: `Este morador possui ${assignedBills.length} conta(s) no catálogo e ${assignedActive.length} fatura(s) mensais vinculadas. Desative o morador ou remova os vínculos primeiro.`,
        });
    }

    await db.User.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

// ---------------------------------------------------------------------------
// Data Sources CRUD: Tables, Emails, APIs + Connector Testers
// ---------------------------------------------------------------------------

function normalizeTableEntries(rawEntries) {
    if (!Array.isArray(rawEntries)) return [];
    const normalized = [];
    for (const item of rawEntries) {
        const month = Number(item?.period?.month ?? item?.month);
        const year = Number(item?.period?.year ?? item?.year);
        const parsedVal = parseNumberInput(item?.value);
        if (month >= 1 && month <= 12 && year >= 2000 && year <= 2100 && parsedVal.valid && parsedVal.value !== undefined) {
            normalized.push({
                period: { month, year },
                value: parsedVal.value,
            });
        }
    }
    return normalized.sort((a, b) => a.period.year - b.period.year || a.period.month - b.period.month);
}

router.post('/tables', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'O nome da tabela é obrigatório.' });
    const data = normalizeTableEntries(req.body?.data);
    const table = new db.Table({ name, data, status: 'ACTIVE' });
    const saved = await table.save();
    res.status(201).json({ table: saved });
}));

router.put('/tables/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'O nome da tabela é obrigatório.' });
    const updates = {
        name,
        data: normalizeTableEntries(req.body?.data),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    };
    const updated = await db.Table.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ table: updated || { _id: id, ...updates } });
}));

router.delete('/tables/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.Table.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/emails', requireApiAdmin, asyncHandler(async function (req, res) {
    const address = String(req.body?.address || '').trim();
    const subject = String(req.body?.subject || '').trim();
    const dataParser = req.body?.dataParser;
    const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
    const matricula = String(req.body?.matricula || '').replace(/\D/g, '');
    if (!address || !subject || !Object.keys(DataParserEnum).includes(dataParser)) {
        return res.status(400).json({ error: 'Informe remetente, assunto e um parser válido.' });
    }
    const email = new db.Email({ address, subject, dataParser, cpf, matricula, status: 'ACTIVE' });
    const saved = await email.save();
    res.status(201).json({ email: saved });
}));

router.put('/emails/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const address = String(req.body?.address || '').trim();
    const subject = String(req.body?.subject || '').trim();
    const dataParser = req.body?.dataParser;
    const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
    const matricula = String(req.body?.matricula || '').replace(/\D/g, '');
    if (!address || !subject || !Object.keys(DataParserEnum).includes(dataParser)) {
        return res.status(400).json({ error: 'Informe remetente, assunto e um parser válido.' });
    }
    const updates = {
        address,
        subject,
        dataParser,
        cpf,
        matricula,
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    };
    const updated = await db.Email.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ email: updated || { _id: id, ...updates } });
}));

router.delete('/emails/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.Email.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/emails/:id/test', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const email = await db.Email.findById(id).lean();
    if (!email) return res.status(404).json({ error: 'Conector de e-mail não encontrado.' });

    try {
        const parserName = DataParserEnum[email.dataParser];
        const parser = await import(`../parser/${parserName}.js`);
        if (typeof parser.testConnector === 'function') {
            const result = await parser.testConnector(email);
            return res.json(result);
        }
        const message = await emailUtils.getLastMessage(email.address, email.subject);
        if (!message) {
            return res.json({ success: false, message: 'Nenhuma mensagem correspondente encontrada na caixa de entrada.' });
        }
        const parsed = await parser.parseEmailData(message);
        res.json({ success: Boolean(parsed), parsed });
    } catch (err) {
        logger.error({ err, emailId: id, dataParser: email.dataParser }, 'Failed to test email connector');
        res.status(502).json({ success: false, error: err.message || 'Falha ao testar conector.' });
    }
}));

// ---------------------------------------------------------------------------
// Corsan OAuth2 (Azure AD B2C) Connection Endpoints
// ---------------------------------------------------------------------------

router.get('/corsan/oauth/status', requireApiAdmin, asyncHandler(async function (_req, res) {
    const status = await corsanAuth.getOAuthStatus();
    res.json({
        status,
        consoleSnippet: corsanAuth.CONSOLE_EXTRACT_SNIPPET,
    });
}));

router.put('/corsan/oauth/config', requireApiAdmin, asyncHandler(async function (req, res) {
    const status = await corsanAuth.saveOAuthConfig({
        clientId: req.body?.clientId,
        apiScope: req.body?.apiScope,
        apimSubscriptionKey: req.body?.apimSubscriptionKey,
        tenantId: req.body?.tenantId,
    });
    res.json({ status });
}));

router.post('/corsan/oauth/start', requireApiAdmin, asyncHandler(async function (_req, res) {
    await corsanAuth.getOAuthStatus();
    const session = corsanAuth.createPkceAuthSession();
    res.json(session);
}));

router.post('/corsan/oauth/connect', requireApiAdmin, asyncHandler(async function (req, res) {
    const tokenOrUrl = String(req.body?.tokenOrUrl || '').trim();
    if (!tokenOrUrl) {
        return res.status(400).json({ error: 'Informe o token ou URL de redirecionamento da Corsan.' });
    }

    try {
        if (req.body?.clientId || req.body?.apiScope || req.body?.apimSubscriptionKey || req.body?.tenantId) {
            await corsanAuth.saveOAuthConfig({
                clientId: req.body?.clientId,
                apiScope: req.body?.apiScope,
                apimSubscriptionKey: req.body?.apimSubscriptionKey,
                tenantId: req.body?.tenantId,
            });
        }
        const record = await corsanAuth.exchangeAuthorizationInput(tokenOrUrl);
        let matriculas = [];
        try {
            matriculas = await fetchLinkedMatriculas(record.access_token);
        } catch (err) {
            logger.warn({ err }, 'Corsan OAuth saved, but /cliente/matriculas lookup failed');
        }
        const status = await corsanAuth.getOAuthStatus();
        res.json({
            connected: true,
            status,
            matriculas,
        });
    } catch (err) {
        logger.error({ err }, 'Failed to connect Corsan OAuth');
        res.status(400).json({ error: err.message || 'Falha ao validar token OAuth da Corsan.' });
    }
}));

router.delete('/corsan/oauth', requireApiAdmin, asyncHandler(async function (_req, res) {
    await corsanAuth.disconnectOAuth();
    res.json({ connected: false, status: await corsanAuth.getOAuthStatus() });
}));

router.post('/apis', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    const url = String(req.body?.url || '').trim();
    const method = req.body?.method || 'GET';
    const value = String(req.body?.value || '').trim();
    const body = String(req.body?.body || '');

    if (!name || !url || !value) {
        return res.status(400).json({ error: 'Nome, URL e caminho JSON são obrigatórios.' });
    }
    const urlCheck = await validateExternalApiUrlAsync(url);
    if (!urlCheck.valid) {
        return res.status(400).json({ error: urlCheck.error });
    }
    if (!Object.keys(HttpMethodEnum).includes(method)) {
        return res.status(400).json({ error: 'Método HTTP inválido.' });
    }

    const api = new db.API({ name, url, method, body, value, status: 'ACTIVE' });
    const saved = await api.save();
    res.status(201).json({ api: saved });
}));

router.put('/apis/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const name = String(req.body?.name || '').trim();
    const url = String(req.body?.url || '').trim();
    const method = req.body?.method || 'GET';
    const value = String(req.body?.value || '').trim();
    const body = String(req.body?.body || '');

    if (!name || !url || !value) {
        return res.status(400).json({ error: 'Nome, URL e caminho JSON são obrigatórios.' });
    }
    const urlCheck = await validateExternalApiUrlAsync(url);
    if (!urlCheck.valid) {
        return res.status(400).json({ error: urlCheck.error });
    }

    const updates = {
        name,
        url,
        method,
        body,
        value,
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    };
    const updated = await db.API.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ api: updated || { _id: id, ...updates } });
}));

router.delete('/apis/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.API.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/apis/:id/test', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const api = await db.API.findById(id).lean();
    if (!api) return res.status(404).json({ error: 'Conector de API não encontrado.' });

    const urlCheck = await validateExternalApiUrlAsync(api.url);
    if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error });
    }

    try {
        const fetchOptions = {
            method: api.method || 'GET',
            signal: AbortSignal.timeout(10000),
            redirect: 'error',
        };
        if (api.body && ['POST', 'PUT'].includes(api.method)) {
            fetchOptions.body = api.body;
            fetchOptions.headers = { 'Content-Type': 'application/json' };
        }
        const response = await fetch(api.url, fetchOptions);
        if (!response.ok) {
            return res.status(502).json({ success: false, error: `HTTP ${response.status} retornado pelo endpoint.` });
        }
        const payload = await response.json();
        const extracted = billProcessing.resolveJsonPath(payload, api.value);
        res.json({
            success: extracted !== undefined,
            extractedValue: extracted,
            numericValue: parseFloat(extracted),
        });
    } catch (err) {
        res.status(502).json({ success: false, error: err.message || 'Falha ao consultar API externa.' });
    }
}));

// ---------------------------------------------------------------------------
// Reports & Database Stats
// ---------------------------------------------------------------------------

router.get('/reports', asyncHandler(async function (req, res) {
    const [activeBills, allUsers] = await Promise.all([
        db.ActiveBill.find({}).lean(),
        db.User.find({}).lean(),
    ]);

    const rawUserId = req.query.userId ? String(req.query.userId).trim() : 'ALL';
    const userId = !rawUserId || rawUserId === 'ALL' ? 'ALL' : rawUserId;

    const report = buildBillReport({
        activeBills,
        users: allUsers,
        filters: {
            userId,
            startPeriod: req.query.startPeriod ? String(req.query.startPeriod) : '',
            endPeriod: req.query.endPeriod ? String(req.query.endPeriod) : '',
            mode: req.query.mode ? String(req.query.mode) : 'detailed',
        },
        statusEnum: ActiveBillStatusEnum,
        paymentEnum: PaymentTypeEnum,
    });

    const params = new URLSearchParams();
    if (userId) params.set('userId', userId);
    if (report.filters.startPeriod) params.set('startPeriod', report.filters.startPeriod);
    if (report.filters.endPeriod) params.set('endPeriod', report.filters.endPeriod);
    if (report.filters.mode === 'simplified') params.set('mode', 'simplified');
    const qs = params.toString();

    res.json({
        report,
        generatedAt: new Date().toISOString(),
        exportCsvUrl: `/reports/export.csv${qs ? `?${qs}` : ''}`,
    });
}));

router.get('/backup/stats', requireApiAdmin, asyncHandler(async function (_req, res) {
    const stats = await getDatabaseStats();
    res.json({ stats });
}));

// ---------------------------------------------------------------------------
// Notification Preferences, Devices, Preview & History
// ---------------------------------------------------------------------------

function serializeDevice(sub, currentEndpoint = '') {
    const endpoint = String(sub.endpoint || '');
    let host;
    try {
        host = new URL(endpoint).hostname;
    } catch {
        host = '';
    }
    return {
        _id: String(sub._id),
        deviceLabel: sub.deviceLabel || (host ? `Push (${host})` : 'Dispositivo conectado'),
        userId: sub.userId ? String(sub.userId) : null,
        userEmail: sub.userEmail || '',
        enabled: sub.enabled !== false,
        isCurrentDevice: Boolean(currentEndpoint && endpoint === currentEndpoint),
        endpointHint: endpoint.length > 42 ? `${endpoint.slice(0, 26)}…${endpoint.slice(-12)}` : endpoint,
        lastUsedAt: sub.lastUsedAt || null,
        createdAt: sub.created_at || null,
    };
}

function serializeHistoryItem(item) {
    const reason = item.reason || 'UPCOMING_DUE';
    return {
        _id: String(item._id || ''),
        title: item.title || '',
        body: item.body || '',
        reason,
        reasonLabel: NotificationReasonEnum[reason] || reason,
        deliveryStatus: item.deliveryStatus || 'DELIVERED',
        deliveredCount: typeof item.deliveredCount === 'number' ? item.deliveredCount : 1,
        dueDate: item.dueDate || null,
        daysBeforeDue: item.daysBeforeDue ?? null,
        activeBillId: item.activeBill ? String(item.activeBill) : null,
        notifiedAt: item.notifiedAt || item.created_at || null,
    };
}

router.get('/notifications/settings', asyncHandler(async function (req, res) {
    const ctx = req.apiContext;
    const userId = ctx.user?._id || null;
    const isAdmin = Boolean(ctx.isAdmin);
    const currentEndpoint = req.query.endpoint ? String(req.query.endpoint) : '';

    const [effectivePrefs, globalDoc, allSubs, allReminders, unpaidBills] = await Promise.all([
        resolveEffectivePreferences(db, { userId, isAdmin }),
        isAdmin && db.NotificationPreference
            ? db.NotificationPreference.findOne({ scopeKey: 'GLOBAL' }).lean()
            : Promise.resolve(null),
        db.PushNotificationSubscription.find({}).lean(),
        db.BillReminder.find({}).lean(),
        db.ActiveBill.find({ status: 'UNPAID' }).lean(),
    ]);

    const globalDefaults = globalDoc
        ? sanitizeNotificationPreferences(globalDoc, getDefaultNotificationPreferences({ isAdmin: true }))
        : getDefaultNotificationPreferences({ isAdmin: true });

    const visibleSubs = (allSubs || []).filter(sub => {
        if (!userId) return true;
        if (isAdmin && !sub.userId) return true;
        return sub.userId && String(sub.userId) === String(userId);
    });

    const visibleReminders = (allReminders || [])
        .filter(rem => {
            if (isAdmin) return true;
            if (!userId) return true;
            return !rem.userId || String(rem.userId) === String(userId);
        })
        .sort((a, b) => {
            const ta = new Date(a.notifiedAt || a.created_at || 0).getTime();
            const tb = new Date(b.notifiedAt || b.created_at || 0).getTime();
            return tb - ta;
        })
        .slice(0, 30);

    const preview = computeNextScheduledPreview({
        bills: unpaidBills || [],
        prefs: effectivePrefs,
        now: new Date(),
        userId,
    });

    res.json({
        preferences: effectivePrefs,
        globalPreferences: isAdmin ? globalDefaults : null,
        devices: visibleSubs.map(sub => serializeDevice(sub, currentEndpoint)),
        history: visibleReminders.map(serializeHistoryItem),
        preview,
        vapidConfigured: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_MAILTO),
        vapidPublicKey: process.env.VAPID_PUBLIC_KEY || null,
        scopeKey: userId ? `user:${userId}` : 'GLOBAL',
        canEditGlobal: isAdmin,
    });
}));

router.put('/notifications/settings', asyncHandler(async function (req, res) {
    const ctx = req.apiContext;
    const userId = ctx.user?._id || null;
    const isAdmin = Boolean(ctx.isAdmin);
    const requestedScope = req.body?.scope === 'GLOBAL' ? 'GLOBAL' : 'USER';

    if (requestedScope === 'GLOBAL' && !isAdmin) {
        return res.status(403).json({ error: 'Apenas administradores podem alterar o padrão global.' });
    }

    const scopeKey = (requestedScope === 'GLOBAL' || !userId) ? 'GLOBAL' : `user:${userId}`;
    const existingGlobal = await db.NotificationPreference.findOne({ scopeKey: 'GLOBAL' }).lean();
    const fallbackBase = existingGlobal
        ? sanitizeNotificationPreferences(existingGlobal, getDefaultNotificationPreferences({ isAdmin }))
        : getDefaultNotificationPreferences({ isAdmin });

    const sanitized = sanitizeNotificationPreferences(req.body?.preferences || req.body, fallbackBase);
    // Non-admins cannot enable syncFailed admin trigger
    if (!isAdmin && requestedScope !== 'GLOBAL') {
        sanitized.triggers.syncFailed.enabled = false;
    }

    const now = new Date();
    await db.NotificationPreference.findOneAndUpdate(
        { scopeKey },
        {
            $set: {
                scopeKey,
                userId: scopeKey === 'GLOBAL' ? null : userId,
                ...sanitized,
                updated_at: now,
            },
            $setOnInsert: {
                created_at: now,
            },
        },
        { upsert: true, new: true }
    );

    const unpaidBills = await db.ActiveBill.find({ status: 'UNPAID' }).lean();
    const preview = computeNextScheduledPreview({
        bills: unpaidBills || [],
        prefs: sanitized,
        now,
        userId: scopeKey === 'GLOBAL' ? null : userId,
    });

    res.json({
        saved: true,
        scope: requestedScope,
        scopeKey,
        preferences: sanitized,
        preview,
    });
}));

router.post('/notifications/devices/:id/toggle', asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const sub = await db.PushNotificationSubscription.findById(id).lean();
    if (!sub) return res.status(404).json({ error: 'Dispositivo não encontrado.' });

    const ctx = req.apiContext;
    if (!ctx.isAdmin && ctx.user?._id && sub.userId && String(sub.userId) !== String(ctx.user._id)) {
        return res.status(403).json({ error: 'Sem permissão para alterar este dispositivo.' });
    }

    const nextEnabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : sub.enabled === false;
    const updated = await db.PushNotificationSubscription.findOneAndUpdate(
        { _id: id },
        { $set: { enabled: nextEnabled, updated_at: new Date() } },
        { new: true }
    );

    res.json({ device: serializeDevice(updated || { ...sub, enabled: nextEnabled }) });
}));

router.patch('/notifications/devices/:id', asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const label = String(req.body?.deviceLabel || '').trim().slice(0, 80);
    if (!label) return res.status(400).json({ error: 'Informe um nome para o dispositivo.' });

    const sub = await db.PushNotificationSubscription.findById(id).lean();
    if (!sub) return res.status(404).json({ error: 'Dispositivo não encontrado.' });

    const ctx = req.apiContext;
    if (!ctx.isAdmin && ctx.user?._id && sub.userId && String(sub.userId) !== String(ctx.user._id)) {
        return res.status(403).json({ error: 'Sem permissão para renomear este dispositivo.' });
    }

    const updated = await db.PushNotificationSubscription.findOneAndUpdate(
        { _id: id },
        { $set: { deviceLabel: label, updated_at: new Date() } },
        { new: true }
    );

    res.json({ device: serializeDevice(updated || { ...sub, deviceLabel: label }) });
}));

router.delete('/notifications/devices/:id', asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const sub = await db.PushNotificationSubscription.findById(id).lean();
    if (!sub) return res.status(404).json({ error: 'Dispositivo não encontrado.' });

    const ctx = req.apiContext;
    if (!ctx.isAdmin && ctx.user?._id && sub.userId && String(sub.userId) !== String(ctx.user._id)) {
        return res.status(403).json({ error: 'Sem permissão para remover este dispositivo.' });
    }

    await db.PushNotificationSubscription.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/notifications/test', asyncHandler(async function (req, res) {
    const ctx = req.apiContext;
    const userId = ctx.user?._id || null;
    const targetEndpoint = req.body?.endpoint ? String(req.body.endpoint) : '';

    const allSubs = await db.PushNotificationSubscription.find({}).lean();
    let targetSubs;

    if (targetEndpoint) {
        targetSubs = (allSubs || []).filter(s => {
            if (s.endpoint !== targetEndpoint) return false;
            if (!ctx.isAdmin && (!userId || !s.userId || String(s.userId) !== String(userId))) return false;
            return s.enabled !== false;
        });
        if (targetSubs.length === 0) {
            return res.status(403).json({ error: 'Sem permissão para enviar notificação para este aparelho.' });
        }
    } else {
        targetSubs = (allSubs || []).filter(s => {
            if (s.enabled === false) return false;
            if (!userId) return true;
            return (s.userId && String(s.userId) === String(userId)) || (ctx.isAdmin && !s.userId);
        });
    }

    const result = await sendTestPushNotification(db, {
        subscriptions: targetSubs,
        userId,
        title: req.body?.title ? String(req.body.title).slice(0, 120) : undefined,
        body: req.body?.body ? String(req.body.body).slice(0, 240) : undefined,
    });

    if (result.error) {
        return res.status(400).json({ error: result.error, deliveredCount: 0 });
    }

    res.json({ deliveredCount: result.deliveredCount });
}));

router.post('/notifications/trigger-check', requireApiAdmin, asyncHandler(async function (_req, res) {
    const reminderDays = parseInt(process.env.REMINDER_DAYS || '3', 10);
    const result = await checkAndNotify(db, reminderDays, { force: true });
    res.json({
        success: true,
        sentCount: result?.sentCount || 0,
        evaluatedUsers: result?.evaluatedUsers || 0,
        skipped: result?.skipped || null,
    });
}));

router.delete('/notifications/history', asyncHandler(async function (req, res) {
    const ctx = req.apiContext;
    const userId = ctx.user?._id || null;
    if (ctx.isAdmin && req.query.all === 'true') {
        await db.BillReminder.deleteMany({});
    } else if (userId) {
        await db.BillReminder.deleteMany({ userId });
    } else if (ctx.isAdmin) {
        await db.BillReminder.deleteMany({});
    }
    res.json({ cleared: true });
}));

export default router;
