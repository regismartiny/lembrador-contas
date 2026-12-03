import base64Util from './base64Util.js';
import logger from './logger.js';

async function loadGmail() {
    return (await import('./gmail.js')).default;
}

async function loadPDFParser() {
    const mod = await import('pdf2json');
    return mod.default || mod;
}

async function getMessagesByDateInterval(sender, subject, startDate, endDate) {
    startDate = formatDateYYYYMMDD(startDate)
    endDate = formatDateYYYYMMDD(endDate)
    let query = `from:${sender} subject:"${subject}" after:${startDate} before:${endDate}`
    const gmail = await loadGmail();
    let messages = await gmail.findMessages(query)
    
    if (!messages || messages.length == 0) return false
    logger.debug({ messageCount: messages.length }, 'Gmail messages matched date interval');

    let fullMessages = []

    for (const message of messages) {
        let fullMessage = await gmail.getMessage(message.id, null)

        if (!fullMessage) continue

        fullMessages.push(fullMessage)
    }
    logger.debug({ messageCount: fullMessages.length }, 'Gmail messages loaded');

    return fullMessages
}

async function getMessages(sender, subject) {
    const gmail = await loadGmail();
    let messages = await gmail.findMessages(`from:${sender} subject:"${subject}"`)
    
    if (!messages || messages.length == 0) return false
    logger.debug({ messageCount: messages.length }, 'Gmail messages matched query');

    let fullMessages = []

    for (const message of messages) {
        let fullMessage = await gmail.getMessage(message.id, null)

        if (!fullMessage) continue

        fullMessages.push(fullMessage)
    }

    logger.debug({ messageCount: fullMessages.length }, 'Gmail messages loaded');

    return fullMessages
}

async function getLastMessage(sender, subject) {
    const gmail = await loadGmail();
    let messages = await gmail.findMessages(`from:${sender} subject:"${subject}"`)

    if (!messages || messages.length == 0) return false

    return await gmail.getMessage(messages[0].id, null)
}

async function getRecentMessages(sender, subject, maxResults = 5) {
    const queryParts = [];
    if (sender) queryParts.push(`from:${sender}`);
    if (subject) queryParts.push(`subject:"${subject}"`);
    queryParts.push('newer_than:1d');

    const gmail = await loadGmail();
    const messages = await gmail.findMessages(queryParts.join(' '));
    if (!messages || messages.length === 0) return [];

    const recentSlice = messages.slice(0, maxResults);
    const fullMessages = [];
    for (const message of recentSlice) {
        const fullMessage = await gmail.getMessage(message.id, null);
        if (fullMessage) fullMessages.push(fullMessage);
    }
    return fullMessages;
}

async function getAttachmentFromMessage(message) {
    const headers = message.payload.headers;
    
    //escape double quotes
    for (let i = 0; i < headers.length; i++) {
        if (headers[i].name === 'To') {
            headers[i].value = headers[i].value.replace(/"/g, '\\"');
        }
    }

    message.payload.headers = headers;

    const gmail = await loadGmail();
    let attachments = await gmail.getAttachments(message);

    if (!attachments) return;

    logger.debug({ attachmentCount: attachments.length }, 'Gmail attachments found');
    const att = attachments[0];
    att.attachment.data = base64Util.fixBase64(att.attachment.data);
    return att;
}

async function getPDFFromAttachment(attData) {
    const binArray = base64Util.base64ToBin(attData);
    const PDFParser = await loadPDFParser();

    const savedWorker = globalThis.Worker;
    globalThis.Worker = undefined;
    try {
        const pdfParser = new PDFParser();

        logger.debug('Parsing email PDF attachment');
        const pdfData = await new Promise((resolve, reject) => {
            pdfParser.on('pdfParser_dataError', errData => {
                logger.error({ err: errData.parserError }, 'Failed to parse email PDF');
                reject(errData.parserError || new Error('Failed to parse email PDF'));
            });
            pdfParser.on('pdfParser_dataReady', (data) => {
                resolve(data);
            });
            pdfParser.parseBuffer(binArray);
        });
        return pdfData;
    } finally {
        globalThis.Worker = savedWorker;
    }
}

function formatDateYYYYMMDD(date) {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}/${m}/${d}`
}

export default { getMessagesByDateInterval, getMessages, getLastMessage, getRecentMessages, getAttachmentFromMessage, getPDFFromAttachment };