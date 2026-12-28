import express from 'express';
import mongoose from 'mongoose';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import { requireApiAuth, requireApiAdmin, isValidObjectId } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

router.post('/users', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Informe nome e um e-mail válido.' });
    }
    const admin = Boolean(req.body?.admin === true || req.body?.admin === 'true');
    const user = new db.User({ name, email, admin, status: 'ACTIVE' });
    const saved = await user.save();
    res.status(201).json({ user: saved });
}));

router.put('/users/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Informe nome e um e-mail válido.' });
    }

    const updates = {
        name,
        email,
        admin: Boolean(req.body?.admin === true || req.body?.admin === 'true'),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
        updated_at: new Date(),
    };
    const updated = await db.User.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true, runValidators: true });
    res.json({ user: updated || { _id: id, ...updates } });
}));

router.delete('/users/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const mongoUserId = new mongoose.Types.ObjectId(id);
    const [bills, activeBills] = await Promise.all([
        db.Bill.find({ users: mongoUserId }).lean(),
        db.ActiveBill.find({ users: mongoUserId }).lean(),
    ]);

    const hasUser = (arr) => (arr || []).some(u => String(u?._id || u) === id);
    const assignedBills = bills.filter(b => hasUser(b.users));
    const assignedActive = activeBills.filter(b => hasUser(b.users));

    if (assignedBills.length > 0 || assignedActive.length > 0) {
        return res.status(409).json({
            error: `Este morador possui ${assignedBills.length} conta(s) no catálogo e ${assignedActive.length} fatura(s) mensais vinculadas. Desative o morador ou remova os vínculos primeiro.`,
        });
    }

    await db.User.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

export default router;
