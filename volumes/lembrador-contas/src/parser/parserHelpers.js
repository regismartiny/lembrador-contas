export function findHTMLPart(payload) {
    if (!payload) return null;
    if (payload.mimeType === 'text/html' && payload.body && payload.body.data) {
        return payload.body.data;
    }
    if (payload.parts) {
        for (const part of payload.parts) {
            const result = findHTMLPart(part);
            if (result) return result;
        }
    }
    return null;
}

export function parseBrazilianCurrency(value) {
    const normalized = value.includes(',')
        ? value.replace(/\./g, '').replace(',', '.')
        : value;
    return parseFloat(normalized);
}
