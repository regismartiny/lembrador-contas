import base64Util from '../util/base64Util.js';
import emailUtils from '../util/emailUtils.js';
import logger from '../util/logger.js';
import jsdom from 'jsdom';
import { findHTMLPart, parseBrazilianCurrency } from './parserHelpers.js';

export async function fetch(address, subject, period) {
    let startDate = new Date(period.year, period.month, 1)
    let endDate = new Date(period.year, period.month + 1, 0)

    const messages = 
        await emailUtils.getMessagesByDateInterval(address, subject, startDate, endDate);
    if (!messages || messages.length === 0) {
        logger.warn({ year: period.year, month: period.month + 1 }, 'No CPFL email found for period');
        return []
    }

    let message = messages[0] //use only the first message
        logger.debug({ messageCount: messages.length }, 'CPFL emails found');
    const parsedData = await parseEmailData(message);
    if (!parsedData) {
        return []
    }
    
    let response = { 
        dueDate: parsedData.vencimento, 
        value: parsedData.valor,
        referencePeriod: parsedData.mesReferencia || undefined,
        pixCode: parsedData.pixCode || '',
        barcode: parsedData.barcode || '',
    }

    return [response]
}

export function extractPaymentCodesFromHTML(text) {
    if (!text) return { pixCode: '', barcode: '' };
    const pixMatch = text.match(/(000201[0-9A-Za-z.@\-_:/\s]{30,300})/);
    const cleanPix = pixMatch ? pixMatch[1].replace(/\s+/g, '').trim() : '';
    const barcodeMatch = text.match(/\b(\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d[\s.]+\d{11,12}[-\s.]?\d|\d{44,48})\b/);
    const cleanBarcode = barcodeMatch ? barcodeMatch[1].replace(/\s+/g, ' ').trim() : '';
    return { pixCode: cleanPix, barcode: cleanBarcode };
}

export function parseEmailData(msg) {
    try {
        let data = findHTMLPart(msg.payload)
        if (!data) return
        
        let base64str = base64Util.fixBase64(data)
        const text = base64Util.base64ToText(base64str)
        
        return parseHTML(text)
    } catch(e) {
        logger.error({ err: e }, 'Failed to parse CPFL email HTML');
        return null
    }
}

export function parseHTML(text) {
    const dom = new jsdom.JSDOM(text)
    try {
        const elemValor = querySelectorIncludesText(dom, 'span', 'R$')
        const elemVencimento = elemValor.parentElement.parentElement.previousElementSibling.childNodes[0].childNodes[1]
        const elemMesReferencia = elemValor.parentElement.parentElement.previousElementSibling.previousElementSibling.childNodes[0].childNodes[1]
        const elemInstalacao = elemValor.parentElement.parentElement.previousElementSibling.previousElementSibling.previousElementSibling.childNodes[0].childNodes[1]
        const valor = elemValor.innerHTML.substring(elemValor.innerHTML.indexOf('R$'))
        const vencimento = elemVencimento.innerHTML.substring(4)
        const mesReferencia = elemMesReferencia.innerHTML.substring(4)
        const instalacao = elemInstalacao.innerHTML.substring(4)
        const { pixCode, barcode } = extractPaymentCodesFromHTML(text)
        return { 
            instalacao, 
            vencimento : parseDDMMYYYY(vencimento),
            mesReferencia, 
            valor : parseBrazilianCurrency(valor.replace(/&nbsp;/gi, ' ').replace(/^R\$\s*/i, '').trim()),
            pixCode,
            barcode,
        }
    } finally {
        dom.window.close()
    }
}

function parseDDMMYYYY(str) {
    const [day, month, year] = str.split('/').map(Number)
    return new Date(year, month - 1, day)
}

function querySelectorIncludesText(dom, selector, text) {
    return Array.from(dom.window.document.querySelectorAll(selector))
        .find(el => el.textContent.includes(text));
}

export default { fetch, parseHTML, parseEmailData }