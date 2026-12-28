import express from 'express';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import corsanAuth from '../../util/corsanAuth.js';
import { sortPeriodKeys, computeClosedPeriods } from '../../util/periodLock.js';
import {
    PeriodFilterEnum,
    StatusEnum,
    HttpMethodEnum,
    ValueSourceTypeEnum,
    BillTypeEnum,
    PaymentTypeEnum,
    ActiveBillStatusEnum,
    DataParserEnum,
} from '../../enums.js';
import { requireApiAuth, serializeActiveBill, buildPreviousValueLookup, listAvailablePdfFilesAsync } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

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

export default router;
