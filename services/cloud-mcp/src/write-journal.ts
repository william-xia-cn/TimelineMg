import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { ServiceError } from './types.js';

export type WriteReceipt = { status: 'ok'; space_id: string; task_id: string; snapshot_version: string; cloud_updated_at: string };
export type WriteEvidence = { before: string; after: string; recovery: string };
type VerifiedFingerprint = (before: string) => string;
export interface WriteJournal {
    acquire(space: string, key: string, fingerprint: string, verifiedFingerprint?: VerifiedFingerprint): Promise<WriteReceipt | null>;
    prepare(space: string, key: string, evidence: WriteEvidence): Promise<void>;
    complete(space: string, key: string, result: WriteReceipt, expected: WriteEvidence): Promise<void>;
    confirmed(space: string, key: string, result: WriteReceipt): Promise<boolean>;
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

    async acquire(space: string, key: string, fingerprint: string, verifiedFingerprint?: VerifiedFingerprint) {
        const { lock, receipt } = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const [lease, operation] = await tx.getAll(lock, receipt);
            const verified = operation.get('status') === 'verified';
            const stored = operation.get('fingerprint');
            if (operation.exists && stored !== fingerprint) {
                // A relaxed match may only return an existing verified receipt, never acquire a lock.
                const before = operation.get('before');
                if (!verified || !verifiedFingerprint || typeof before !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(before) ||
                    typeof stored !== 'string' || verifiedFingerprint(before) !== stored) throw new ServiceError('idempotency_conflict');
            }
            if (verified) {
                const result = operation.get('result') as WriteReceipt | undefined;
                if (result?.status !== 'ok') throw new ServiceError('write_review_required');
                return result;
            }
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

    prepare(space: string, key: string, evidence: WriteEvidence) {
        return this.change(space, key, 'preparing', (tx, { lock, receipt }) => {
            tx.update(lock, { status: 'pending' });
            tx.update(receipt, { ...evidence, status: 'pending' });
        });
    }

    complete(space: string, key: string, result: WriteReceipt, expected: WriteEvidence) {
        const { lock, receipt } = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const [lease, operation] = await tx.getAll(lock, receipt);
            if (lease.get('key') !== key || lease.get('status') !== 'pending' || operation.get('status') !== 'pending' ||
                Object.entries(expected).some(([field, value]) => operation.get(field) !== value)) {
                throw new ServiceError('write_review_required');
            }
            tx.update(receipt, { result, status: 'verified', verifiedAt: new Date() });
            tx.delete(lock);
        });
    }

    confirmed(space: string, key: string, result: WriteReceipt) {
        const { lock, receipt } = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const [lease, operation] = await tx.getAll(lock, receipt);
            const stored = operation.get('result') as WriteReceipt | undefined;
            return lease.get('key') !== key && operation.get('status') === 'verified' &&
                Object.entries(result).every(([field, value]) => stored?.[field as keyof WriteReceipt] === value);
        }, { readOnly: true });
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
