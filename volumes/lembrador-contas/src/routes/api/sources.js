import express from 'express';
import db from '../../db.js';
import logger from '../../util/logger.js';
import asyncHandler from '../../util/asyncHandler.js';
import billProcessing from '../../util/billProcessing.js';
import emailUtils from '../../util/emailUtils.js';
import corsanAuth from '../../util/corsanAuth.js';
import { fetchLinkedMatriculas } from '../../parser/corsanEmailParser.js';
import { validateExternalApiUrlAsync } from '../../util/urlValidator.js';
import { HttpMethodEnum, DataParserEnum } from '../../enums.js';
import { requireApiAuth, requireApiAdmin, isValidObjectId, parseNumberInput } from './helpers.js';

const router = express.Router();

router.use(requireApiAuth);

function normalizeTableEntries(rawEntries) {
    if (!Array.isArray(rawEntries)) return [];
    const normalized = [];
    for (const item of rawEntries) {
        const month = Number(item?.period?.month ?? item?.month);
        const year = Number(item?.period?.year ?? item?.year);
        const parsedVal = parseNumberInput(item?.value);
        if (month >= 1 && month <= 12 && year >= 2000 && year <= 2100 && parsedVal.valid && parsedVal.value !== undefined) {
            normalized.push({
                period: { month, year },
                value: parsedVal.value,
            });
        }
    }
    return normalized.sort((a, b) => a.period.year - b.period.year || a.period.month - b.period.month);
}

router.post('/tables', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'O nome da tabela é obrigatório.' });
    const data = normalizeTableEntries(req.body?.data);
    const table = new db.Table({ name, data, status: 'ACTIVE' });
    const saved = await table.save();
    res.status(201).json({ table: saved });
}));

router.put('/tables/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'O nome da tabela é obrigatório.' });
    const updates = {
        name,
        data: normalizeTableEntries(req.body?.data),
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    };
    const updated = await db.Table.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ table: updated || { _id: id, ...updates } });
}));

router.delete('/tables/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.Table.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/emails', requireApiAdmin, asyncHandler(async function (req, res) {
    const address = String(req.body?.address || '').trim();
    const subject = String(req.body?.subject || '').trim();
    const dataParser = req.body?.dataParser;
    const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
    const matricula = String(req.body?.matricula || '').replace(/\D/g, '');
    if (!address || !subject || !Object.keys(DataParserEnum).includes(dataParser)) {
        return res.status(400).json({ error: 'Informe remetente, assunto e um parser válido.' });
    }
    const email = new db.Email({ address, subject, dataParser, cpf, matricula, status: 'ACTIVE' });
    const saved = await email.save();
    res.status(201).json({ email: saved });
}));

router.put('/emails/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const address = String(req.body?.address || '').trim();
    const subject = String(req.body?.subject || '').trim();
    const dataParser = req.body?.dataParser;
    const cpf = String(req.body?.cpf || '').replace(/\D/g, '');
    const matricula = String(req.body?.matricula || '').replace(/\D/g, '');
    if (!address || !subject || !Object.keys(DataParserEnum).includes(dataParser)) {
        return res.status(400).json({ error: 'Informe remetente, assunto e um parser válido.' });
    }
    const updates = {
        address,
        subject,
        dataParser,
        cpf,
        matricula,
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    };
    const updated = await db.Email.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ email: updated || { _id: id, ...updates } });
}));

router.delete('/emails/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.Email.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/emails/:id/test', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const email = await db.Email.findById(id).lean();
    if (!email) return res.status(404).json({ error: 'Conector de e-mail não encontrado.' });

    try {
        const parserName = DataParserEnum[email.dataParser];
        const parser = await import(`../parser/${parserName}.js`);
        if (typeof parser.testConnector === 'function') {
            const result = await parser.testConnector(email);
            return res.json(result);
        }
        const message = await emailUtils.getLastMessage(email.address, email.subject);
        if (!message) {
            return res.json({ success: false, message: 'Nenhuma mensagem correspondente encontrada na caixa de entrada.' });
        }
        const parsed = await parser.parseEmailData(message);
        res.json({ success: Boolean(parsed), parsed });
    } catch (err) {
        logger.error({ err, emailId: id, dataParser: email.dataParser }, 'Failed to test email connector');
        res.status(502).json({ success: false, error: err.message || 'Falha ao testar conector.' });
    }
}));

// ---------------------------------------------------------------------------
// Corsan OAuth2 (Azure AD B2C) Connection Endpoints
// ---------------------------------------------------------------------------

router.get('/corsan/oauth/status', requireApiAdmin, asyncHandler(async function (_req, res) {
    const status = await corsanAuth.getOAuthStatus();
    res.json({
        status,
        consoleSnippet: corsanAuth.CONSOLE_EXTRACT_SNIPPET,
    });
}));

router.put('/corsan/oauth/config', requireApiAdmin, asyncHandler(async function (req, res) {
    const status = await corsanAuth.saveOAuthConfig({
        clientId: req.body?.clientId,
        apiScope: req.body?.apiScope,
        apimSubscriptionKey: req.body?.apimSubscriptionKey,
        tenantId: req.body?.tenantId,
    });
    res.json({ status });
}));

router.post('/corsan/oauth/start', requireApiAdmin, asyncHandler(async function (_req, res) {
    await corsanAuth.getOAuthStatus();
    const session = corsanAuth.createPkceAuthSession();
    res.json(session);
}));

router.post('/corsan/oauth/connect', requireApiAdmin, asyncHandler(async function (req, res) {
    const tokenOrUrl = String(req.body?.tokenOrUrl || '').trim();
    if (!tokenOrUrl) {
        return res.status(400).json({ error: 'Informe o token ou URL de redirecionamento da Corsan.' });
    }

    try {
        if (req.body?.clientId || req.body?.apiScope || req.body?.apimSubscriptionKey || req.body?.tenantId) {
            await corsanAuth.saveOAuthConfig({
                clientId: req.body?.clientId,
                apiScope: req.body?.apiScope,
                apimSubscriptionKey: req.body?.apimSubscriptionKey,
                tenantId: req.body?.tenantId,
            });
        }
        const record = await corsanAuth.exchangeAuthorizationInput(tokenOrUrl);
        let matriculas = [];
        try {
            matriculas = await fetchLinkedMatriculas(record.access_token);
        } catch (err) {
            logger.warn({ err }, 'Corsan OAuth saved, but /cliente/matriculas lookup failed');
        }
        const status = await corsanAuth.getOAuthStatus();
        res.json({
            connected: true,
            status,
            matriculas,
        });
    } catch (err) {
        logger.error({ err }, 'Failed to connect Corsan OAuth');
        res.status(400).json({ error: err.message || 'Falha ao validar token OAuth da Corsan.' });
    }
}));

router.delete('/corsan/oauth', requireApiAdmin, asyncHandler(async function (_req, res) {
    await corsanAuth.disconnectOAuth();
    res.json({ connected: false, status: await corsanAuth.getOAuthStatus() });
}));

router.post('/apis', requireApiAdmin, asyncHandler(async function (req, res) {
    const name = String(req.body?.name || '').trim();
    const url = String(req.body?.url || '').trim();
    const method = req.body?.method || 'GET';
    const value = String(req.body?.value || '').trim();
    const body = String(req.body?.body || '');

    if (!name || !url || !value) {
        return res.status(400).json({ error: 'Nome, URL e caminho JSON são obrigatórios.' });
    }
    const urlCheck = await validateExternalApiUrlAsync(url);
    if (!urlCheck.valid) {
        return res.status(400).json({ error: urlCheck.error });
    }
    if (!Object.keys(HttpMethodEnum).includes(method)) {
        return res.status(400).json({ error: 'Método HTTP inválido.' });
    }

    const api = new db.API({ name, url, method, body, value, status: 'ACTIVE' });
    const saved = await api.save();
    res.status(201).json({ api: saved });
}));

router.put('/apis/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });

    const name = String(req.body?.name || '').trim();
    const url = String(req.body?.url || '').trim();
    const method = req.body?.method || 'GET';
    const value = String(req.body?.value || '').trim();
    const body = String(req.body?.body || '');

    if (!name || !url || !value) {
        return res.status(400).json({ error: 'Nome, URL e caminho JSON são obrigatórios.' });
    }
    const urlCheck = await validateExternalApiUrlAsync(url);
    if (!urlCheck.valid) {
        return res.status(400).json({ error: urlCheck.error });
    }

    const updates = {
        name,
        url,
        method,
        body,
        value,
        status: ['ACTIVE', 'INACTIVE'].includes(req.body?.status) ? req.body.status : 'ACTIVE',
    };
    const updated = await db.API.findOneAndUpdate({ _id: id }, { $set: updates }, { new: true });
    res.json({ api: updated || { _id: id, ...updates } });
}));

router.delete('/apis/:id', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    await db.API.findOneAndDelete({ _id: id });
    res.json({ deleted: true, id });
}));

router.post('/apis/:id/test', requireApiAdmin, asyncHandler(async function (req, res) {
    const { id } = req.params;
    if (!isValidObjectId(id)) return res.status(400).json({ error: 'ID inválido.' });
    const api = await db.API.findById(id).lean();
    if (!api) return res.status(404).json({ error: 'Conector de API não encontrado.' });

    const urlCheck = await validateExternalApiUrlAsync(api.url);
    if (!urlCheck.valid) {
        return res.status(400).json({ success: false, error: urlCheck.error });
    }

    try {
        const fetchOptions = {
            method: api.method || 'GET',
            signal: AbortSignal.timeout(10000),
            redirect: 'error',
        };
        if (api.body && ['POST', 'PUT'].includes(api.method)) {
            fetchOptions.body = api.body;
            fetchOptions.headers = { 'Content-Type': 'application/json' };
        }
        const response = await fetch(api.url, fetchOptions);
        if (!response.ok) {
            return res.status(502).json({ success: false, error: `HTTP ${response.status} retornado pelo endpoint.` });
        }
        const payload = await response.json();
        const extracted = billProcessing.resolveJsonPath(payload, api.value);
        res.json({
            success: extracted !== undefined,
            extractedValue: extracted,
            numericValue: parseFloat(extracted),
        });
    } catch (err) {
        res.status(502).json({ success: false, error: err.message || 'Falha ao consultar API externa.' });
    }
}));

export default router;
