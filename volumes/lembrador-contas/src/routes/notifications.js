import express from 'express';
import logger from '../util/logger.js';
import asyncHandler from '../util/asyncHandler.js';
import db from '../db.js';
import { checkAndNotify } from '../util/notificationScheduler.js';
import { requireAdmin } from '../middleware/auth.js';
import { generateToken } from '../middleware/csrf.js';

const router = express.Router();

router.get('/push/public_key', function (req, res) {
   const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
   if (!vapidPublicKey) {
      return res.status(503).json({ error: 'Push notifications not configured (VAPID_PUBLIC_KEY missing)' })
   }
   const csrfToken = res.locals.csrfToken || generateToken(req, res);
   return res.status(200).json({ publicKey: vapidPublicKey, csrfToken })
});

router.post('/push/register', asyncHandler(async function (req, res) {
   let subscription = req.body.subscription
   if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'Invalid subscription object' })
   }
   let endpoint = subscription.endpoint
   let keys = subscription.keys
   const rawLabel = typeof req.body.deviceLabel === 'string' ? req.body.deviceLabel.trim().slice(0, 80) : ''
   const sessionEmail = req.session?.email || ''
   let userId = null
   if (sessionEmail && db.User && typeof db.User.findOne === 'function') {
      const user = await db.User.findOne({ email: sessionEmail }).lean()
      if (user?._id) userId = user._id
   }

   const subscriptionFound = await db.PushNotificationSubscription.find({ endpoint }).lean()
   logger.debug({ matchingSubscriptions: subscriptionFound.length }, 'Push subscription lookup completed')
   if (!subscriptionFound.length) {
      logger.info('Saving registration')
      const subDoc = new db.PushNotificationSubscription({
         endpoint,
         keys,
         userId,
         userEmail: sessionEmail,
         deviceLabel: rawLabel || 'Navegador / Dispositivo',
         enabled: true,
      });
      await subDoc.save()
      logger.info("PushNotificationSubscription saved")
   } else if (typeof db.PushNotificationSubscription.findOneAndUpdate === 'function') {
      const updates = { keys, enabled: true, updated_at: new Date() }
      if (userId) updates.userId = userId
      if (sessionEmail) updates.userEmail = sessionEmail
      if (rawLabel) updates.deviceLabel = rawLabel
      await db.PushNotificationSubscription.findOneAndUpdate({ endpoint }, { $set: updates })
   }
   return res.status(201).send()
}));

router.post('/push/send', requireAdmin, asyncHandler(async function (req, res) {
   logger.info('Manual push notification check requested')
   // Trigger the scheduler's check-and-notify logic (manual trigger for testing)
   const reminderDays = parseInt(process.env.REMINDER_DAYS || '3', 10);
   await checkAndNotify(db, reminderDays, { force: true });
   return res.status(201).send()
}));

export default router;
