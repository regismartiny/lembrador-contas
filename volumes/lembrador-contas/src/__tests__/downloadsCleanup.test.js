import { describe, test, expect } from 'bun:test';
import fs from 'fs';
import path from 'path';

// db.js and logger.js are mocked globally via src/__tests__/setup.js (bunfig.toml preload)
import { mockData, resetMockData } from './setup.js';
import { cleanupDownloads } from '../util/downloadsCleanup.js';

// Use a workspace-local temp base instead of os.tmpdir(): the system temp
// directory may be unwritable when tests are launched through a shim/spawn
// wrapper (EPERM on mkdtemp), while the project directory is always writable.
function makeTempDir(prefix) {
    const base = path.join(import.meta.dir, '.tmp');
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
}

function ageFile(filePath, days) {
    const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    fs.utimesSync(filePath, when, when);
}

describe('cleanupDownloads', () => {
    test('removes old unreferenced files but keeps files referenced by an ActiveBill', async () => {
        const dir = makeTempDir('lembrador-cleanup-');
        const orphan = path.join(dir, 'corsan_fatura_orphan.pdf');
        const referenced = path.join(dir, 'uploaded_invoice.pdf');
        const fresh = path.join(dir, 'corsan_fatura_fresh.pdf');
        fs.writeFileSync(orphan, '%PDF-1.4 stub');
        fs.writeFileSync(referenced, '%PDF-1.4 stub');
        fs.writeFileSync(fresh, '%PDF-1.4 stub');
        ageFile(orphan, 10);
        ageFile(referenced, 10);

        mockData.activeBills.push({ _id: 'bill-1', name: 'CORSAN', attachmentFilename: 'uploaded_invoice.pdf' });
        try {
            await cleanupDownloads(dir);
            expect(fs.existsSync(orphan)).toBe(false);
            expect(fs.existsSync(referenced)).toBe(true);
            expect(fs.existsSync(fresh)).toBe(true);
        } finally {
            resetMockData();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('ignores a missing downloads directory without throwing', async () => {
        const missing = path.join(import.meta.dir, '.tmp', `lembrador-cleanup-missing-${Date.now()}`);
        await cleanupDownloads(missing); // must not throw
        expect(fs.existsSync(missing)).toBe(false);
    });

    test('keeps dotfiles untouched', async () => {
        const dir = makeTempDir('lembrador-cleanup-dot-');
        const dotfile = path.join(dir, '.corsan_session_tokens.json');
        fs.writeFileSync(dotfile, '{}');
        ageFile(dotfile, 10);
        try {
            await cleanupDownloads(dir);
            expect(fs.existsSync(dotfile)).toBe(true);
        } finally {
            resetMockData();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
