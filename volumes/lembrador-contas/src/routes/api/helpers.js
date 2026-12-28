import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import { NotificationReasonEnum } from '../../enums.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getCandidateDownloadDirs() {
    const cwdDownloads = path.resolve(process.cwd(), 'downloads');
    const appDownloads = path.resolve(__dirname, '../../downloads');
    return Array.from(new Set([cwdDownloads, appDownloads]));
}

export async function findPdfFilePathAsync(filename) {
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

export async function getWritableDownloadsDirAsync() {
    const dir = path.resolve(process.cwd(), 'downloads');
    await fs.promises.mkdir(dir, { recursive: true });
    return dir;
}

export async function listAvailablePdfFilesAsync() {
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

export function parseNumberInput(raw) {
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

export function isValidObjectId(id) {
    return typeof id === 'string' && mongoose.Types.ObjectId.isValid(id) && /^[a-fA-F0-9]{24}$/.test(id);
}

export async function resolveSessionContext(req) {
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

export const requireApiAuth = asyncHandler(async function (req, res, next) {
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

export const requireApiAdmin = asyncHandler(async function (req, res, next) {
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

export function normalizeReferencePeriod(refPeriod) {
    if (!refPeriod || typeof refPeriod !== 'string') return '';
    const trimmed = refPeriod.trim();
    const match = /^(\d{1,2})\/(\d{4})$/.exec(trimmed);
    if (!match) return trimmed;
    const month = Number(match[1]);
    const year = Number(match[2]);
    if (month < 1 || month > 12) return trimmed;
    return `${String(month).padStart(2, '0')}/${year}`;
}

export function periodToSortKey(refPeriod) {
    if (!refPeriod || typeof refPeriod !== 'string') return 0;
    const parts = refPeriod.trim().split('/');
    if (parts.length !== 2) return 0;
    const month = Number(parts[0]);
    const year = Number(parts[1]);
    if (!month || !year) return 0;
    return year * 12 + (month - 1);
}

export function serializeActiveBill(bill, prevValueMap = new Map(), configuredBillsByName = new Map(), availablePdfSet = null) {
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

export async function serializeSingleActiveBill(bill) {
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

export function buildPreviousValueLookup(activeBills) {
    const map = new Map();
    for (const bill of activeBills) {
        if (bill.value === null || bill.value === undefined || Number.isNaN(Number(bill.value))) continue;
        const key = `${(bill.name || '').toLowerCase()}::${periodToSortKey(bill.referencePeriod)}`;
        map.set(key, Number(bill.value));
    }
    return map;
}


// ---- Notification serializers (moved from notificationSettings) ----
export function serializeDevice(sub, currentEndpoint = '') {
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

export function serializeHistoryItem(item) {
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
