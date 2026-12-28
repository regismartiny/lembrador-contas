import express from 'express';
import db from '../../db.js';
import asyncHandler from '../../util/asyncHandler.js';
import { requireApiAuth, requireApiAdmin, isValidObjectId } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

router.post('/bills', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    const company = String(req.body?.company || '').trim();
    const dueDay = parseInt(req.body?.dueDay, 10);
    const valueSourceType = req.body?.valueSourceType;
    const valueSourceId = String(req.body?.valueSourceId || '').trim();

    if (!name || !company) {
        return res.status(400).json({ error: 'Nome e empresa são obrigatórios.' });
    }
    if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
        return res.status(400).json({ error: 'Dia de vencimento deve estar entre 1 e 31.' });
    }
    if (!['TABLE', 'EMAIL', 'API'].includes(valueSourceType) || !valueSourceId) {
        return res.status(400).json({ error: 'Selecione uma fonte de dados válida.' });
    }

    const users = Array.isArray(req.body?.users) ? req.body.users : (req.body?.users ? [req.body.users] : []);
    const bill = new db.Bill({
        users,
        name,
        company,
        dueDay,
        type: ['RECURRENT_SERVICE', 'PURCHASE'].includes(req.body?.type) ? req.body.type : 'RECURRENT_SERVICE',
        valueSourceType,
        valueSourceId,
        paymentType: ['PIX', 'DINHEIRO'].includes(req.body?.paymentType) ? req.body.paymentType : 'PIX',
        icon: String(req.body?.icon || '').trim(),
        pixKey: String(req.body?.pixKey || '').trim(),
        category: String(req.body?.category || '').trim(),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    });

    const saved = await bill.save();
    res.status(201).json({ bill: saved });
}));

router.put('/bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const name = String(req.body?.name || '').trim();
    const company = String(req.body?.company || '').trim();
    const dueDay = parseInt(req.body?.dueDay, 10);
    if (!name || !company || !Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
        return res.status(400).json({ error: 'Preencha nome, empresa e dia de vencimento (1–31).' });
    }

    const updates = {
        users: Array.isArray(req.body?.users) ? req.body.users : [],
        name,
        company,
        dueDay,
        type: ['RECURRENT_SERVICE', 'PURCHASE'].includes(req.body?.type) ? req.body.type : 'RECURRENT_SERVICE',
        valueSourceType: ['TABLE', 'EMAIL', 'API'].includes(req.body?.valueSourceType) ? req.body.valueSourceType : 'TABLE',
        valueSourceId: String(req.body?.valueSourceId || '').trim(),
        paymentType: ['PIX', 'DINHEIRO'].includes(req.body?.paymentType) ? req.body.paymentType : 'PIX',
        icon: String(req.body?.icon || '').trim(),
        pixKey: String(req.body?.pixKey || '').trim(),
        category: String(req.body?.category || '').trim(),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
        updated_at: new Date(),
    };

    const updated = await db.Bill.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ bill: updated || { _id: id, ...updates } });
}));

router.delete('/bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.Bill.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

export default router;
