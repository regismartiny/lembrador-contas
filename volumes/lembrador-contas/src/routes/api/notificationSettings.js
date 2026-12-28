import express from 'express';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import {
    checkAndNotify,
    sendTestPushNotification,
    resolveEffectivePreferences,
    getDefaultNotificationPreferences,
    sanitizeNotificationPreferences,
    computeNextScheduledPreview,
} from '../../util/notificationScheduler.js';
import { requireApiAuth, requireApiAdmin, isValidObjectId, serializeDevice, serializeHistoryItem } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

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
