import express from 'express';
import fs from 'fs';
import path from 'path';
import db from '../../db.js';
import logger from '../../util/logger.js';
import asyncHandler from '../../util/asyncHandler.js';
import { dispatchEventNotification } from '../../util/notificationScheduler.js';
import { parseMultipartRequest, MultipartUploadError } from '../../util/multipartParser.js';
import {
    getBillPeriodKey,
    computeClosedPeriods,
    sortPeriodKeys,
    getClosedPeriodsFromDb,
    isPeriodClosedInDb,
    hasClosedPeriodConfirmation,
    buildClosedPeriodError,
} from '../../util/periodLock.js';
import {
    requireApiAuth,
    requireApiAdmin,
    isValidObjectId,
    parseNumberInput,
    normalizeReferencePeriod,
    serializeActiveBill,
    serializeSingleActiveBill,
    findPdfFilePathAsync,
    getWritableDownloadsDirAsync,
    listAvailablePdfFilesAsync,
} from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

router.post('/active-bills', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    if (!name) {
        return res.status(400).json({ error: 'O nome da fatura é obrigatório.' });
    }
    const parsedValue = parseNumberInput(req.body?.value);
    if (!parsedValue.valid) {
        return res.status(400).json({ error: 'Valor monetário inválido.' });
    }

    const now = new Date();
    const defaultPeriod = `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
    const status = ['PAID', 'UNPAID', 'ERROR'].includes(req.body?.status) ? req.body.status : 'UNPAID';
    const users = Array.isArray(req.body?.users) ? req.body.users : (req.body?.users ? [req.body.users] : []);
    const dueDate = req.body?.dueDate ? new Date(req.body.dueDate) : now;
    const referencePeriod = normalizeReferencePeriod(String(req.body?.referencePeriod || defaultPeriod));
    const targetPeriod = getBillPeriodKey({ dueDate, referencePeriod });

    if (targetPeriod && await isPeriodClosedInDb(targetPeriod)) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError([targetPeriod]));
        }
        logger.info({ period: targetPeriod, actor: req.apiContext.actorName, action: 'create_active_bill' }, 'Admin confirmed edit on closed period');
    }

    const doc = new db.ActiveBill({
        users,
        name,
        company: String(req.body?.company || '').trim(),
        dueDate,
        value: parsedValue.value,
        icon: String(req.body?.icon || '').trim(),
        status,
        paymentType: ['PIX', 'DINHEIRO'].includes(req.body?.paymentType) ? req.body.paymentType : 'PIX',
        referencePeriod,
        pixCode: String(req.body?.pixCode || '').trim(),
        barcode: String(req.body?.barcode || '').trim(),
        notes: String(req.body?.notes || '').trim(),
        attachmentFilename: req.body?.attachmentFilename ? path.basename(String(req.body.attachmentFilename)) : '',
        paidAt: status === 'PAID' ? now : null,
        paidBy: status === 'PAID' ? req.apiContext.actorName : '',
    });

    const saved = await doc.save();
    const periodClosed = targetPeriod ? await isPeriodClosedInDb(targetPeriod) : false;
    res.status(201).json({ activeBill: await serializeSingleActiveBill(saved), periodClosed, period: targetPeriod });
}));

router.patch('/active-bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }

    const existing = await db.ActiveBill.findById(id).lean();
    if (!existing) {
        return res.status(404).json({ error: 'Fatura não encontrada.' });
    }

    const updates = { updated_at: new Date() };

    if (req.body.name !== undefined) {
        const name = String(req.body.name).trim();
        if (!name) return res.status(400).json({ error: 'Nome não pode ficar vazio.' });
        updates.name = name;
    }
    if (req.body.company !== undefined) updates.company = String(req.body.company).trim();
    if (req.body.dueDate !== undefined) updates.dueDate = req.body.dueDate ? new Date(req.body.dueDate) : null;
    if (req.body.value !== undefined) {
        const parsed = parseNumberInput(req.body.value);
        if (!parsed.valid) return res.status(400).json({ error: 'Valor inválido.' });
        updates.value = parsed.value;
    }
    if (req.body.users !== undefined) {
        updates.users = Array.isArray(req.body.users) ? req.body.users : [req.body.users].filter(Boolean);
    }
    if (req.body.paymentType !== undefined && ['PIX', 'DINHEIRO'].includes(req.body.paymentType)) {
        updates.paymentType = req.body.paymentType;
    }
    if (req.body.referencePeriod !== undefined) {
        updates.referencePeriod = normalizeReferencePeriod(String(req.body.referencePeriod));
    }
    if (req.body.pixCode !== undefined) updates.pixCode = String(req.body.pixCode).trim();
    if (req.body.barcode !== undefined) updates.barcode = String(req.body.barcode).trim();
    if (req.body.notes !== undefined) updates.notes = String(req.body.notes).trim();
    if (req.body.icon !== undefined) updates.icon = String(req.body.icon).trim();
    if (req.body.attachmentFilename !== undefined) {
        updates.attachmentFilename = req.body.attachmentFilename ? path.basename(String(req.body.attachmentFilename)) : '';
    }

    if (req.body.status !== undefined && ['PAID', 'UNPAID', 'ERROR'].includes(req.body.status)) {
        updates.status = req.body.status;
        if (req.body.status === 'PAID' && existing.status !== 'PAID') {
            updates.paidAt = new Date();
            updates.paidBy = req.apiContext.actorName;
        } else if (req.body.status !== 'PAID') {
            updates.paidAt = null;
            updates.paidBy = '';
        }
    }

    const existingPeriod = getBillPeriodKey(existing);
    const targetPeriod = getBillPeriodKey({
        dueDate: updates.dueDate !== undefined ? updates.dueDate : existing.dueDate,
        referencePeriod: updates.referencePeriod !== undefined ? updates.referencePeriod : existing.referencePeriod,
    });
    const closedSet = await getClosedPeriodsFromDb();
    const affectedClosed = [existingPeriod, targetPeriod].filter(p => p && closedSet.has(p));
    if (affectedClosed.length > 0) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError(affectedClosed));
        }
        logger.info({ periods: affectedClosed, billId: id, actor: req.apiContext.actorName, action: 'update_active_bill' }, 'Admin confirmed edit on closed period');
    }

    const updated = await db.ActiveBill.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    const periodClosed = targetPeriod ? await isPeriodClosedInDb(targetPeriod) : false;
    res.json({
        activeBill: await serializeSingleActiveBill(updated || { ...existing, ...updates, _id: id }),
        periodClosed,
        period: targetPeriod,
    });
}));

router.post('/active-bills/:id/toggle-paid', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }

    const existing = await db.ActiveBill.findById(id).lean();
    if (!existing) {
        return res.status(404).json({ error: 'Fatura não encontrada.' });
    }

    const existingPeriod = getBillPeriodKey(existing);
    if (existingPeriod && await isPeriodClosedInDb(existingPeriod)) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError([existingPeriod]));
        }
        logger.info({ period: existingPeriod, billId: id, actor: req.apiContext.actorName, action: 'toggle_paid' }, 'Admin confirmed edit on closed period');
    }

    const targetPaid = typeof req.body?.paid === 'boolean' ? req.body.paid : existing.status !== 'PAID';
    const now = new Date();
    const updates = targetPaid
        ? {
            status: 'PAID',
            paidAt: now,
            paidBy: req.apiContext.actorName,
            updated_at: now,
        }
        : {
            status: 'UNPAID',
            paidAt: null,
            paidBy: '',
            updated_at: now,
        };

    const updated = await db.ActiveBill.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    const periodClosed = existingPeriod ? await isPeriodClosedInDb(existingPeriod) : false;
    const finalBill = updated || { ...existing, ...updates, _id: id };

    // Fire-and-forget real-time notifications for shared bill status & period completion
    const billUsers = Array.isArray(finalBill.users) ? finalBill.users : [];
    if (billUsers.length > 1) {
        const actorName = req.apiContext.actorName || 'Alguém';
        const actionText = targetPaid ? 'marcou como paga' : 'reabriu como pendente';
        dispatchEventNotification(db, {
            type: 'SHARED_BILL_PAID',
            title: targetPaid ? 'Conta compartilhada paga' : 'Conta compartilhada reaberta',
            body: `${actorName} ${actionText} a conta "${finalBill.name}".`,
            bill: finalBill,
            actorUserId: req.apiContext.user?._id || null,
            url: '/carteira',
        }).catch(() => {});
    }
    if (targetPaid && periodClosed && existingPeriod) {
        dispatchEventNotification(db, {
            type: 'PERIOD_CLOSED',
            title: 'Todas as contas do mês foram quitadas!',
            body: `O período ${existingPeriod} está 100% pago.`,
            bill: finalBill,
            url: '/relatorios',
        }).catch(() => {});
    }

    res.json({
        activeBill: await serializeSingleActiveBill(finalBill),
        periodClosed,
        period: existingPeriod,
    });
}));

router.post('/active-bills/pay-batch', requireApiAdmin, asyncHandler(async function (req, res) {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(isValidObjectId) : [];
    if (ids.length === 0) {
        return res.status(400).json({ error: 'Selecione ao menos uma fatura válida.' });
    }

    const allBills = await db.ActiveBill.find({}).lean();
    const closedSet = computeClosedPeriods(allBills);
    const idSet = new Set(ids.map(String));
    const affectedClosed = allBills
        .filter(b => idSet.has(String(b._id)))
        .map(b => getBillPeriodKey(b))
        .filter(p => p && closedSet.has(p));

    if (affectedClosed.length > 0) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError(affectedClosed));
        }
        logger.info({ periods: affectedClosed, actor: req.apiContext.actorName, action: 'pay_batch' }, 'Admin confirmed edit on closed period');
    }

    const now = new Date();
    const results = await Promise.all(ids.map((id) =>
        db.ActiveBill.findOneAndUpdate(
            { _id: id },
            {
                $set: {
                    status: 'PAID',
                    paidAt: now,
                    paidBy: req.apiContext.actorName,
                    updated_at: now,
                },
            },
            { new: true }
        )
    ));
    const updatedDocs = results.filter(Boolean);
    const hasAnyAttachment = updatedDocs.some(doc => Boolean(doc.attachmentFilename));
    const availablePdfSet = hasAnyAttachment
        ? new Set((await listAvailablePdfFilesAsync()).map(f => f.filename))
        : null;
    const updatedBills = updatedDocs.map(updated => serializeActiveBill(updated, new Map(), new Map(), availablePdfSet));
    const closedPeriods = sortPeriodKeys(await getClosedPeriodsFromDb());

    res.json({ updatedCount: updatedBills.length, activeBills: updatedBills, closedPeriods });
}));

router.delete('/active-bills/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }
    const existing = await db.ActiveBill.findById(id).lean();
    if (existing) {
        const existingPeriod = getBillPeriodKey(existing);
        if (existingPeriod && await isPeriodClosedInDb(existingPeriod)) {
            if (!hasClosedPeriodConfirmation(req)) {
                return res.status(423).json(buildClosedPeriodError([existingPeriod]));
            }
            logger.info({ period: existingPeriod, billId: id, actor: req.apiContext.actorName, action: 'delete_active_bill' }, 'Admin confirmed edit on closed period');
        }
    }
    await db.ActiveBill.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.get('/active-bills/:id/pdf', asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }
    const bill = await db.ActiveBill.findById(id).lean();
    if (!bill || !bill.attachmentFilename) {
        return res.status(404).json({ error: 'Nenhum PDF anexado a esta fatura.' });
    }

    const filePath = await findPdfFilePathAsync(bill.attachmentFilename);
    if (!filePath) {
        return res.status(404).json({ error: 'Arquivo PDF não encontrado no servidor.' });
    }

    const safeName = path.basename(filePath);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"`);
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
        if (!res.headersSent) {
            res.status(404).json({ error: 'Arquivo PDF não encontrado no servidor.' });
        } else {
            res.destroy();
        }
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
}));

router.post('/active-bills/:id/pdf', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
        return res.status(400).json({ error: 'ID inválido.' });
    }
    const bill = await db.ActiveBill.findById(id).lean();
    if (!bill) {
        return res.status(404).json({ error: 'Fatura não encontrada.' });
    }

    const billPeriod = getBillPeriodKey(bill);
    if (billPeriod && await isPeriodClosedInDb(billPeriod)) {
        if (!hasClosedPeriodConfirmation(req)) {
            return res.status(423).json(buildClosedPeriodError([billPeriod]));
        }
        logger.info({ period: billPeriod, billId: id, actor: req.apiContext.actorName, action: 'upload_pdf' }, 'Admin confirmed edit on closed period');
    }

    let parsedUpload;
    try {
        parsedUpload = await parseMultipartRequest(req);
    } catch (err) {
        if (err instanceof MultipartUploadError) {
            return res.status(err.status).json({ error: err.message });
        }
        throw err;
    }

    const uploaded = parsedUpload.files?.pdfFile || Object.values(parsedUpload.files || {})[0];
    if (!uploaded || !uploaded.data || uploaded.data.length < 5) {
        return res.status(400).json({ error: 'Envie um arquivo PDF válido.' });
    }

    if (!uploaded.data.subarray(0, 5).toString('ascii').startsWith('%PDF')) {
        return res.status(400).json({ error: 'O arquivo enviado não é um PDF válido.' });
    }

    const slug = String(bill.name || 'fatura')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'fatura';
    const filename = `${slug}_${Date.now()}.pdf`;
    const targetDir = await getWritableDownloadsDirAsync();
    await fs.promises.writeFile(path.join(targetDir, filename), uploaded.data);

    const updated = await db.ActiveBill.findOneAndUpdate(
        { _id: id },
        { $set: { attachmentFilename: filename, updated_at: new Date() } },
        { new: true }
    );

    res.status(201).json({
        activeBill: serializeActiveBill(updated || { ...bill, attachmentFilename: filename }, new Map(), new Map(), new Set([filename])),
        filename,
    });
}));

export default router;
