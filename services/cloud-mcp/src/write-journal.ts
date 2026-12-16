import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { ServiceError } from './types.js';

export type WriteReceipt = { status: 'ok'; space_id: string; task_id: string; snapshot_version: string; cloud_updated_at: string };
export interface WriteJournal {
    acquire(space: string, key: string, fingerprint: string): Promise<WriteReceipt | null>;
    prepare(space: string, key: string, evidence: { before: string; after: string; recovery: string }): Promise<void>;
    complete(space: string, key: string, result: WriteReceipt): Promise<void>;
    cancel(space: string, key: string): Promise<void>;
    cancelBeforeUpload(space: string, key: string): Promise<void>;
}

export function writeLockTime(value: unknown): number | undefined {
    const ms = value instanceof Timestamp ? value.toMillis() : value instanceof Date ? value.getTime() : NaN;
    return Number.isFinite(ms) ? ms : undefined;
}

export class WriteBusyError extends ServiceError {
    constructor(readonly sinceMs?: number) { super('write_busy'); }
}

export class FirestoreWriteJournal implements WriteJournal {
    constructor(private readonly db: Firestore) {}

    private refs(space: string, key: string) {
        const lock = this.db.collection('timewhereMcpWriteLocks').doc(space);
        return { lock, receipt: lock.collection('operations').doc(key) };
    }

    async acquire(space: string, key: string, fingerprint: string) {
        const { lock, receipt } = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const [lease, operation] = await tx.getAll(lock, receipt);
            if (operation.exists && operation.get('fingerprint') !== fingerprint) throw new ServiceError('idempotency_conflict');
            if (operation.get('status') === 'verified') return operation.get('result') as WriteReceipt;
            if (lease.get('status') === 'pending') throw new ServiceError('write_review_required');
            if (lease.exists || operation.exists) {
                throw new WriteBusyError(writeLockTime((lease.exists ? lease : operation).get('createdAt')));
            }
            tx.create(lock, { key, status: 'preparing', createdAt: new Date() });
            tx.create(receipt, { fingerprint, status: 'preparing', createdAt: new Date() });
            return null;
        });
    }

    private change(space: string, key: string, stage: 'preparing' | 'pending',
        edit: (tx: FirebaseFirestore.Transaction, refs: ReturnType<FirestoreWriteJournal['refs']>) => void) {
        const refs = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const lock = await tx.get(refs.lock);
            if (lock.get('key') !== key || lock.get('status') !== stage) throw new ServiceError('write_review_required');
            edit(tx, refs);
        });
    }

    prepare(space: string, key: string, evidence: { before: string; after: string; recovery: string }) {
        return this.change(space, key, 'preparing', (tx, { lock, receipt }) => {
            tx.update(lock, { status: 'pending' });
            tx.update(receipt, { ...evidence, status: 'pending' });
        });
    }

    complete(space: string, key: string, result: WriteReceipt) {
        return this.change(space, key, 'pending', (tx, { lock, receipt }) => {
            tx.update(receipt, { result, status: 'verified', verifiedAt: new Date() });
            tx.delete(lock);
        });
    }

    cancel(space: string, key: string) {
        return this.change(space, key, 'preparing', (tx, { lock, receipt }) => {
            tx.delete(receipt);
            tx.delete(lock);
        });
    }

    cancelBeforeUpload(space: string, key: string) {
        return this.change(space, key, 'pending', (tx, { lock, receipt }) => {
            tx.delete(receipt);
            tx.delete(lock);
        });
    }
}
