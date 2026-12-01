import logger from './logger.js';
import WebPush from 'web-push';

// Lazy import db to avoid circular dependency with www/app
// `db.js` lives in src/, so from src/util this should be ../db.js
const getDb = async () => (await import('../db.js')).default;

let schedulerInterval = null;

/**
 * Start the notification scheduler.
 * Runs checkAndNotify() on a fixed interval (default: every hour).
 */
export function startScheduler() {
    const intervalMs = parseInt(process.env.NOTIFICATION_CHECK_INTERVAL || '3600000', 10);
    const reminderDays = parseInt(process.env.REMINDER_DAYS || '3', 10);

    logger.info({ intervalMs, reminderDays }, 'Notification scheduler started');

    // Lazy-load db module and wait for connection before first run
    getDb().then((db) => {
        const runCheck = async () => {
            try {
                await checkAndNotify(db, reminderDays);
                await cleanupExpiredSubscriptions(db);
            } catch (err) {
                logger.error({ err }, 'Notification scheduler run failed');
            }
        };

        const waitForConnection = () => {
            return new Promise((resolve) => {
                if (db.Mongoose?.connection?.readyState === 1) {
                    runCheck().then(resolve);
                    return;
                }
                let settled = false;
                let timer;
                const handler = async () => {
                    if (settled) return;
                    settled = true;
                    if (timer) clearTimeout(timer);
                    db.Mongoose?.connection?.off?.('open', handler);
                    await runCheck();
                    resolve();
                };
                db.Mongoose?.connection?.once?.('open', handler);
                // Fallback: after 10 seconds, run anyway
                timer = setTimeout(handler, 10000);
            });
        };

        waitForConnection().then(() => {
            schedulerInterval = setInterval(runCheck, intervalMs);
        });
    }).catch((err) => {
        logger.error({ err }, 'Notification scheduler failed to load database module');
    });
}

/**
 * Stop the notification scheduler.
 */
export function stopScheduler() {
    if (schedulerInterval) {
        clearInterval(schedulerInterval);
        schedulerInterval = null;
        logger.info('Notification scheduler stopped');
    }
}

export function getDaysUntilDue(dueDate, now = new Date()) {
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const due = new Date(dueDate);
    const dueStart = new Date(due.getFullYear(), due.getMonth(), due.getDate());
    return Math.round((dueStart.getTime() - todayStart.getTime()) / (24 * 60 * 60 * 1000));
}

export function formatDueMessage(billName, daysUntilDue) {
    if (daysUntilDue <= 0) {
        return `A conta "${billName}" vence hoje.`;
    }
    if (daysUntilDue === 1) {
        return `A conta "${billName}" vence amanhã.`;
    }
    return `A conta "${billName}" vence em ${daysUntilDue} dias.`;
}

/**
 * Check for unpaid bills due soon and send push notifications.
 * Idempotent: skips bills that already have a reminder with notifiedAt set.
 */
export async function checkAndNotify(db, reminderDays) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidMailto = process.env.VAPID_MAILTO;

    if (!vapidPublicKey || !vapidPrivateKey || !vapidMailto) {
        logger.warn('VAPID credentials are missing; skipping notification check');
        return;
    }

    try {
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const dueDateLimit = new Date(now);
        dueDateLimit.setDate(now.getDate() + reminderDays);
        dueDateLimit.setHours(23, 59, 59, 999);

        // Find UNPAID active bills within the reminder window
        const unpaidBills = await db.ActiveBill.find({
            status: 'UNPAID',
            dueDate: { $gte: todayStart, $lte: dueDateLimit }
        }).lean();

        if (!unpaidBills.length) {
            logger.debug('No unpaid bills within reminder window');
            return;
        }

        logger.info({ unpaidBillCount: unpaidBills.length }, 'Found bills within notification window');

        // Get existing reminders only for candidate bills to avoid loading full history
        const unpaidBillIds = unpaidBills.map(b => b._id).filter(Boolean);
        const existingReminders = await db.BillReminder.find({
            activeBill: { $in: unpaidBillIds },
            notifiedAt: { $ne: null }
        }).lean();
        const notifiedBillIds = new Set(
            existingReminders
                .filter(r => r.notifiedAt !== null && r.activeBill != null)
                .map(r => r.activeBill.toString())
        );

        const billsToNotify = unpaidBills.filter(bill => {
            const billIdStr = bill._id ? bill._id.toString() : null;
            if (billIdStr && notifiedBillIds.has(billIdStr)) {
                logger.debug({ billId: billIdStr }, 'Bill reminder already exists');
                return false;
            }
            return true;
        });

        if (!billsToNotify.length) {
            return;
        }

        // Load subscriptions once for the entire notification batch
        let activeSubscriptions = await db.PushNotificationSubscription.find({}).lean();
        if (!activeSubscriptions.length) {
            logger.debug('No active push subscriptions');
            return;
        }

        for (const bill of billsToNotify) {
            const billIdStr = bill._id ? bill._id.toString() : null;
            const daysUntilDue = getDaysUntilDue(bill.dueDate, now);
            const title = 'Lembrador de Contas: Conta próxima do vencimento!';
            const body = formatDueMessage(bill.name, daysUntilDue);

            // Send push to all active subscriptions
            const { deliveredCount, expiredSubs } = await sendPushToSubscriptions(db, activeSubscriptions, { title, body });
            if (expiredSubs.size > 0) {
                activeSubscriptions = activeSubscriptions.filter(s => !expiredSubs.has(s));
            }

            // Create a BillReminder record only if at least one notification was delivered
            if (deliveredCount > 0 && billIdStr) {
                const reminder = new db.BillReminder({
                    title,
                    body,
                    status: 'CREATED',
                    dueDate: bill.dueDate,
                    daysBeforeDue: daysUntilDue,
                    activeBill: bill._id,
                    notifiedAt: new Date()
                });
                await reminder.save();
                logger.info({ billId: billIdStr, deliveredCount }, 'Created bill reminder');
            }
        }
    } catch (err) {
        logger.error({ err }, 'Notification check failed');
    }
}

/**
 * Send a push notification to a pre-fetched list of active subscriptions in parallel.
 * Returns delivered count and IDs of expired subscriptions removed from DB.
 */
async function sendPushToSubscriptions(db, subscriptions, { title, body }) {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    const vapidMailto = process.env.VAPID_MAILTO;
    let deliveredCount = 0;
    const expiredSubs = new Set();

    if (!subscriptions.length) {
        return { deliveredCount, expiredSubs };
    }

    const payload = JSON.stringify({ title, body });
    const vapidOptions = {
        vapidDetails: { subject: `mailto:${vapidMailto}`, publicKey: vapidPublicKey, privateKey: vapidPrivateKey }
    };

    await Promise.allSettled(subscriptions.map(async (sub) => {
        try {
            await WebPush.sendNotification(
                {
                    endpoint: sub.endpoint,
                    keys: {
                        p256dh: sub.keys.p256dh,
                        auth: sub.keys.auth
                    }
                },
                payload,
                vapidOptions
            );
            deliveredCount++;
            logger.debug('Push notification delivered');
        } catch (err) {
            if (err.statusCode === 410 || err.statusCode === 404) {
                logger.warn({ statusCode: err.statusCode }, 'Push subscription expired; removing it');
                expiredSubs.add(sub);
                await db.PushNotificationSubscription.deleteOne({ _id: sub._id });
            } else {
                logger.error({ errorName: err.name, statusCode: err.statusCode }, 'Failed to send push notification');
            }
        }
    }));

    return { deliveredCount, expiredSubs };
}

/**
 * Clean up expired or gone subscriptions.
 */
async function cleanupExpiredSubscriptions(db) {
    try {
        const now = new Date();
        if (typeof db.PushNotificationSubscription.deleteMany === 'function') {
            const result = await db.PushNotificationSubscription.deleteMany({
                expirationTime: { $ne: null, $lt: now }
            });
            const removed = result?.deletedCount || 0;
            if (removed > 0) {
                logger.info({ removedCount: removed }, 'Cleaned up expired push subscriptions');
            }
            return;
        }

        const subscriptions = await db.PushNotificationSubscription.find({}).lean();
        let removed = 0;

        for (const sub of subscriptions) {
            if (sub.expirationTime && new Date(sub.expirationTime) < now) {
                await db.PushNotificationSubscription.deleteOne({ _id: sub._id });
                logger.info('Removed expired push subscription');
                removed++;
            }
        }

        if (removed > 0) {
            logger.info({ removedCount: removed }, 'Cleaned up expired push subscriptions');
        }
    } catch (err) {
        logger.error({ err }, 'Failed to clean up expired push subscriptions');
    }
}
