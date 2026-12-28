import express from 'express';
import sessionRouter from './api/session.js';
import pushRouter from './api/push.js';
import bootstrapRouter from './api/bootstrap.js';
import activeBillsRouter from './api/activeBills.js';
import syncRouter from './api/sync.js';
import catalogRouter from './api/catalog.js';
import residentsRouter from './api/residents.js';
import sourcesRouter from './api/sources.js';
import apiReportsRouter from './api/apiReports.js';
import notificationSettingsRouter from './api/notificationSettings.js';

const router = express.Router();

// Mounted in the same order as the former monolith so the /api/* surface
// (including the per-module requireApiAuth guards) is unchanged.
router.use(sessionRouter);
router.use(pushRouter);
router.use(bootstrapRouter);
router.use(activeBillsRouter);
router.use(syncRouter);
router.use(catalogRouter);
router.use(residentsRouter);
router.use(sourcesRouter);
router.use(apiReportsRouter);
router.use(notificationSettingsRouter);

export default router;
