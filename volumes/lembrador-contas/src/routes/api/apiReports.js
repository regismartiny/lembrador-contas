import express from 'express';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import { buildBillReport } from '../../util/reportService.js';
import { getDatabaseStats } from '../../util/backupService.js';
import { ActiveBillStatusEnum, PaymentTypeEnum } from '../../enums.js';
import { requireApiAuth, requireApiAdmin } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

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

export default router;
