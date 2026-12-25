import fs from 'fs';
import path from 'path';
import db from '../db.js';
import logger from './logger.js';

const DOWNLOADS_RETENTION_DAYS = parseInt(process.env.DOWNLOADS_RETENTION_DAYS || '7', 10);

/**
 * Removes old files from the downloads directory, but NEVER deletes files that
 * are still referenced by an ActiveBill (user-uploaded invoice PDFs and parser
 * downloads kept as attachments). The database must be connected so the
 * reference check can run; otherwise cleanup is skipped entirely (fail-safe).
 */
export async function cleanupDownloads(dir = path.resolve(process.cwd(), 'downloads')) {
    if (db.Mongoose?.connection?.readyState !== 1) {
        logger.debug('Skipping downloads cleanup: MongoDB is not connected');
        return;
    }

    try {
        const referenced = new Set(
            (await db.ActiveBill.distinct('attachmentFilename'))
                .map(f => path.basename(String(f).trim()))
                .filter(Boolean)
        );

        const files = await fs.promises.readdir(dir);
        const now = Date.now();
        const maxAge = DOWNLOADS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        let removed = 0;

        for (const file of files) {
            if (file.startsWith('.')) continue;
            if (referenced.has(file)) continue;

            const filePath = path.join(dir, file);
            try {
                const stat = await fs.promises.stat(filePath);
                if (!stat.isFile()) continue;
                if (now - stat.mtimeMs > maxAge) {
                    await fs.promises.unlink(filePath);
                    removed += 1;
                    logger.debug({ file }, 'Removed old unreferenced download');
                }
            } catch {
                // ignore individual file errors
            }
        }

        logger.debug({ dir, removed }, 'Downloads cleanup finished');
    } catch (e) {
        if (e?.code !== 'ENOENT') {
            logger.warn({ err: e }, 'Failed to clean up downloads directory');
        }
    }
}

export default { cleanupDownloads };