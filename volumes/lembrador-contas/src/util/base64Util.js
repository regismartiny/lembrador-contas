export default {
    base64ToBin: function (base64str) {
        if (!base64str) return new Uint8Array(0);
        const buf = Buffer.from(base64str.replace(/\s/g, ''), 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },
    fixBase64: function (base64String) {
        return base64String.replace(/_/g, '/').replace(/-/g, '+');
    },
    base64ToText: function (base64String) {
        if (!base64String) return '';
        return Buffer.from(base64String.replace(/\s/g, ''), 'base64').toString('latin1');
    }
}