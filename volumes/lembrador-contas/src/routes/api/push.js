import express from 'express';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import { checkAndNotify } from '../../util/notificationScheduler.js';
import { generateToken } from '../../middleware/csrf.js';
import { requireApiAuth, requireApiAdmin } from './helpers.js';

const router = express.Router();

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

export default router;
