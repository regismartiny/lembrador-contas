import logger from './logger.js';

function getTimestamp(doc) {
    const raw = doc?.updated_at || doc?.created_at;
    if (!raw) return 0;
    const t = new Date(raw).getTime();
    return Number.isFinite(t) ? t : 0;
}

export function dueDateMatchesReferencePeriod(dueDate, referencePeriod) {
    if (!dueDate || !referencePeriod || typeof referencePeriod !== 'string') return false;
    const parts = referencePeriod.split('/');
    if (parts.length !== 2) return false;
    const refMonth = Number(parts[0]);
    const refYear = Number(parts[1]);
    if (!refMonth || !refYear || refMonth < 1 || refMonth > 12) return false;

    const d = new Date(dueDate);
    if (Number.isNaN(d.getTime())) return false;

    return (
        (d.getUTCFullYear() === refYear && d.getUTCMonth() + 1 === refMonth) ||
        (d.getFullYear() === refYear && d.getMonth() + 1 === refMonth)
    );
}

/**
 * Merges and removes duplicate ActiveBill documents that share the same
 * `(name, referencePeriod)` key, preserving PAID status, payment metadata,
 * attachments, and selecting the dueDate that matches `referencePeriod`.
 */
export async function deduplicateActiveBills(ActiveBillModel) {
    if (!ActiveBillModel || typeof ActiveBillModel.find !== 'function') {
        return { mergedGroups: 0, removedCount: 0 };
    }

    const query = ActiveBillModel.find({});
    const docs = typeof query?.lean === 'function' ? await query.lean() : await query;
    if (!Array.isArray(docs) || docs.length <= 1) {
        return { mergedGroups: 0, removedCount: 0 };
    }

    const groups = new Map();
    for (const doc of docs) {
        if (!doc?.name || !doc?.referencePeriod) continue;
        const key = `${doc.name}\0${doc.referencePeriod}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(doc);
    }

    let mergedGroups = 0;
    let removedCount = 0;

    for (const group of groups.values()) {
        if (group.length <= 1) continue;

        group.sort((a, b) => getTimestamp(b) - getTimestamp(a));
        const newest = group[0];
        const paidDocs = group.filter(d => d.status === 'PAID');
        const keeper = paidDocs.length > 0 ? paidDocs[0] : newest;

        const matchingDueDoc = group.find(d =>
            d.dueDate && dueDateMatchesReferencePeriod(d.dueDate, keeper.referencePeriod)
        );
        const bestDueDate = matchingDueDoc
            ? matchingDueDoc.dueDate
            : (group.find(d => d.dueDate)?.dueDate ?? keeper.dueDate);

        const firstNonEmpty = (field) => {
            for (const d of group) {
                if (d[field] !== undefined && d[field] !== null && d[field] !== '') {
                    return d[field];
                }
            }
            return undefined;
        };

        const firstNumber = (field) => {
            for (const d of group) {
                if (typeof d[field] === 'number' && !Number.isNaN(d[field])) {
                    return d[field];
                }
            }
            return undefined;
        };

        const bestUsers =
            group.find(d => Array.isArray(d.users) && d.users.length > 0)?.users ||
            keeper.users ||
            [];

        const mergedFields = {
            users: bestUsers,
            dueDate: bestDueDate,
            status: paidDocs.length > 0 ? 'PAID' : (newest.status || keeper.status || 'UNPAID'),
            updated_at: new Date(),
        };

        if (paidDocs.length > 0) {
            const paidDoc = paidDocs[0];
            if (paidDoc.paidAt) mergedFields.paidAt = paidDoc.paidAt;
            if (paidDoc.paidBy) mergedFields.paidBy = paidDoc.paidBy;
        }

        const bestValue = firstNumber('value');
        if (bestValue !== undefined) mergedFields.value = bestValue;

        for (const field of [
            'billId',
            'company',
            'icon',
            'paymentType',
            'valueSourceType',
            'attachmentFilename',
            'pixCode',
            'barcode',
            'notes',
        ]) {
            const val = firstNonEmpty(field);
            if (val !== undefined) mergedFields[field] = val;
        }

        const duplicateIds = group
            .filter(d => d._id !== undefined && String(d._id) !== String(keeper._id))
            .map(d => d._id);

        if (keeper._id !== undefined) {
            await ActiveBillModel.findOneAndUpdate(
                { _id: keeper._id },
                { $set: mergedFields }
            );
        }

        if (duplicateIds.length > 0) {
            await ActiveBillModel.deleteMany({ _id: { $in: duplicateIds } });
            removedCount += duplicateIds.length;
        }

        mergedGroups += 1;
    }

    if (removedCount > 0) {
        logger.info({ mergedGroups, removedCount }, 'Deduplicated active bills by (name, referencePeriod)');
    }

    return { mergedGroups, removedCount };
}

/**
 * Drops the legacy `(name, dueDate)` unique index, deduplicates any existing
 * `(name, referencePeriod)` duplicates, and ensures a unique index on
 * `(name, referencePeriod)`.
 */
export async function migrateActiveBillIndexes(ActiveBillModel) {
    if (!ActiveBillModel?.collection) return;

    try {
        await ActiveBillModel.collection.dropIndex('name_1_dueDate_1');
        logger.info('Dropped legacy ActiveBill index name_1_dueDate_1');
    } catch (err) {
        const isMissingIndex =
            err?.code === 27 ||
            err?.codeName === 'IndexNotFound' ||
            err?.code === 26 ||
            err?.codeName === 'NamespaceNotFound';
        if (!isMissingIndex) {
            logger.warn({ err }, 'Could not drop legacy ActiveBill index name_1_dueDate_1');
        }
    }

    await deduplicateActiveBills(ActiveBillModel);

    try {
        await ActiveBillModel.collection.createIndex(
            { name: 1, referencePeriod: 1 },
            { unique: true }
        );
    } catch (err) {
        logger.error({ err }, 'Failed to create unique index (name, referencePeriod) on ActiveBill');
    }
}
