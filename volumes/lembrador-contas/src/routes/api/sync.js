import express from 'express';
import db from '../../db.js';
import logger from '../../util/logger.js';
import asyncHandler from '../../util/asyncHandler.js';
import billProcessing from '../../util/billProcessing.js';
import { dispatchEventNotification } from '../../util/notificationScheduler.js';
import { hasClosedPeriodConfirmation } from '../../util/periodLock.js';
import { requireApiAuth, requireApiAdmin } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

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

export default router;
