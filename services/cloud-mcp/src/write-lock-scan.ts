import { Firestore } from '@google-cloud/firestore';
import { pathToFileURL } from 'node:url';
import { pilotSpaceIds } from './pilot-config.js';
import { jsonWriteLogger, scanWriteLocks, type WriteLogger } from './write-observability.js';

// This process needs Firestore read access only, even for spaces with writes disabled.
export function runWriteLockScan(db: Pick<Firestore, 'collection' | 'getAll'>, logger?: WriteLogger, clock?: () => number) {
    return scanWriteLocks(async () => {
        const collection = db.collection('timewhereMcpWriteLocks');
        const refs = pilotSpaceIds.map(id => collection.doc(id));
        const rows = await db.getAll(...refs, { fieldMask: ['status', 'createdAt'] });
        return rows.filter(row => row.exists).map(row => ({
            space: row.id, status: row.get('status'), createdAt: row.get('createdAt')
        }));
    }, logger, clock);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    let db: Firestore | undefined;
    try {
        db = new Firestore();
        if (!await runWriteLockScan(db)) process.exitCode = 1;
    } catch {
        jsonWriteLogger({ severity: 'ERROR', event: 'write_lock_scan', reason: 'scan_failed' });
        process.exitCode = 1;
    } finally {
        await db?.terminate().catch(() => {
            jsonWriteLogger({ severity: 'ERROR', event: 'write_lock_scan', reason: 'scan_shutdown_failed' });
            process.exitCode = 1;
        });
    }
}
