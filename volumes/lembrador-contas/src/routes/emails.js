import express from 'express';
import logger from '../util/logger.js';
import asyncHandler from '../util/asyncHandler.js';
import template from './template.js';
import db from '../db.js';
import emailUtils from '../util/emailUtils.js';
import { requireAdmin } from '../middleware/auth.js';
import { validateObjectId } from '../middleware/validateObjectId.js';
import { validateBody } from '../middleware/validate.js';
import { DataParserEnum } from '../enums.js';

const router = express.Router();

/* GET db.Email page. */
router.get('/list', asyncHandler(async function (req, res) {
    const emails = await db.Email.find({}).lean()
    const emailList = emails.sort((a,b)=>a.address.localeCompare(b.address))
    res.render('email/emailList', { template, title: 'Emails', emailList, statusEnum: db.StatusEnum });
}));

/* GET db.Email JSON */
router.get('/listJSON', asyncHandler(async function (req, res) {
    const emails = await db.Email.find({}).lean()
    res.json(emails);
}));

/* GET New email page. */
router.get('/new', requireAdmin, function (req, res) {
    res.render('email/editEmail', { template, title: 'Cadastro de Email', statusEnum: db.StatusEnum, dataParserEnum: db.DataParserEnum });
});

/* POST to Add Email */
router.post('/add', requireAdmin, validateBody({
    address: { required: true, trim: true, message: 'Remetente é obrigatório.' },
    subject: { required: true, trim: true, message: 'Assunto é obrigatório.' },
    dataParser: { enum: Object.keys(DataParserEnum), enumMessage: 'Parser inválido.' }
}), asyncHandler(async function (req, res) {
    const address = req.body.address
    const subject = req.body.subject
    const dataParser = req.body.dataParser
    const cpf = String(req.body.cpf || '').replace(/\D/g, '')
    const matricula = String(req.body.matricula || '').replace(/\D/g, '')

    const email = new db.Email({ address, subject, dataParser, cpf, matricula })
    await email.save()
    logger.info("Email saved")
    res.redirect("/emails/list")
}));

/* GET Edit Email page. */
router.get('/edit/:id', requireAdmin, validateObjectId('id'), asyncHandler(async function (req, res) {
    const email = await db.Email.findById(req.params.id)
    if (!email) {
        return res.status(404).render('error', { message: 'Email não encontrado.', error: { status: 404 } });
    }
    res.render('email/editEmail', { template, title: 'Edição de Email', statusEnum: db.StatusEnum, dataParserEnum: db.DataParserEnum, email })
}));

/* POST to Update Email */
router.post('/update', requireAdmin, validateBody({
    id: { required: true, message: 'ID é obrigatório.' },
    address: { required: true, trim: true, message: 'Remetente é obrigatório.' },
    subject: { required: true, trim: true, message: 'Assunto é obrigatório.' },
    dataParser: { enum: Object.keys(DataParserEnum), enumMessage: 'Parser inválido.' },
    status: { enum: Object.keys(db.StatusEnum), enumMessage: 'Situação inválida.' }
}), validateObjectId('id'), asyncHandler(async function (req, res) {
    const emailId = req.body.id
    const address = req.body.address
    const subject = req.body.subject
    const dataParser = req.body.dataParser
    const status = req.body.status
    const cpf = String(req.body.cpf || '').replace(/\D/g, '')
    const matricula = String(req.body.matricula || '').replace(/\D/g, '')

    await db.Email.findOneAndUpdate({ _id: emailId }, { $set: { address, subject, dataParser, cpf, matricula, status } }, { new: true })
    logger.info("Email updated")
    res.redirect("/emails/list")
}));

/* POST Remove Email */
router.post('/remove/:id', requireAdmin, validateObjectId('id'), asyncHandler(async function (req, res) {
    await db.Email.findOneAndDelete({ _id: req.params.id })
    res.redirect("/emails/list")
}));

/* GET unread db.Email page. */
router.get('/unread', requireAdmin, asyncHandler(async function (req, res) {
    const { default: gmail } = await import('../util/gmail.js');
    const messages = await gmail.listUnreadMessages();
    logger.info('MENSAGENS BUSCADAS');
    res.render('email/unreadEmails', { title: 'Emails não lidos', messageList: messages });
}));

/* GET email page. */
router.get('/get/:id', requireAdmin, asyncHandler(async function (req, res) {
    const id = req.params.id;
    const { default: gmail } = await import('../util/gmail.js');
    const message = await gmail.getMessage(id, ['From', 'Date', 'Subject']);

    if (!message) {
        return res.status(404).json({ error: 'Mensagem não encontrada.' });
    }

    logger.info('MENSAGEM ENCONTRADA');

    const headers = message.payload?.headers || [];

    for (let i = 0; i < headers.length; i++) {
        if (headers[i].name === 'To') {
            headers[i].value = headers[i].value.replace(/"/g, '\\"');
        }
    }

    if (message.payload) {
        message.payload.headers = headers;
    }

    res.json(message);
}));

router.get('/test/:id', requireAdmin, validateObjectId('id'), asyncHandler(async function (req, res) {
    let emailId = req.params.id;

    const email = await db.Email.findById(emailId);
    if (!email) {
        return res.status(404).send('Email not found');
    }
    let values = [];
    const parserName = db.DataParserEnum[email.dataParser];
    if (!parserName) {
        return res.status(400).send('Parser de dados inválido para este email.');
    }
    const parser = await import(`../parser/${parserName}.js`);
    if (typeof parser.testConnector === 'function') {
        const result = await parser.testConnector(email);
        if (result?.parsed) {
            values = Array.isArray(result.parsed) ? result.parsed : [result.parsed];
        }
    } else {
        const message = await emailUtils.getLastMessage(email.address, email.subject);
        const info = await parser.parseEmailData(message);
        if (info) values.push(info);
    }
    
    res.render('email/emailValue', { template, title: 'Teste de Email', nome: email.address, valor: JSON.stringify(values) });
}));

export default router;
