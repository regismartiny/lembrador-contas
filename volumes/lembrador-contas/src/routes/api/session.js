import express from 'express';
import crypto from 'crypto';
import rateLimit from 'express-rate-limit';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import { generateToken } from '../../middleware/csrf.js';
import { resolveSessionContext } from './helpers.js';

const router = express.Router();

const apiLoginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: 'Muitas tentativas de login. Tente novamente em 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
});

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

export default router;
