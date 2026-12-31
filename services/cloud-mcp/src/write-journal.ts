import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { randomUUID } from 'node:crypto';
import { ServiceError } from './types.js';
import { watchDelays, watchLifetime, type Watch } from './write-protection.js';

export type WriteReceipt = { status: 'ok'; space_id: string; task_id: string; snapshot_version: string; cloud_updated_at: string };
export type WriteEvidence = { before: string; after: string; recovery: string; scope: string; attempt: string };
export type ChromeReceipt = { status: 'ok'; space_id: string; snapshot_version: string; writer: 'chrome' };
export type Replay = { receipt: WriteReceipt | ChromeReceipt; recovery: string };
type VerifiedFingerprint = (before: string) => string;
export interface WriteJournal {
    acquire(space: string, key: string, fingerprint: string, verifiedFingerprint?: VerifiedFingerprint, attempt?: string): Promise<Replay | null>;
    prepare(space: string, key: string, evidence: WriteEvidence): Promise<void>;
    complete(space: string, key: string, result: WriteReceipt, expected: WriteEvidence, watch: Watch): Promise<void>;
    confirmed(space: string, key: string, result: WriteReceipt): Promise<boolean>;
    cancel(space: string, key: string, attempt: string): Promise<void>;
}

export function writeLockTime(value: unknown): number | undefined {
    const ms = value instanceof Timestamp ? value.toMillis() : value instanceof Date ? value.getTime() : NaN;
    return Number.isFinite(ms) ? ms : undefined;
}

export class WriteBusyError extends ServiceError {
    constructor(readonly sinceMs?: number) { super('write_busy'); }
}

export class FirestoreWriteJournal implements WriteJournal {
    constructor(private readonly db: Firestore, private readonly collection = 'timewhereMcpWriteLocks') {}

    private refs(space: string, key: string) {
        const lock = this.db.collection(this.collection).doc(space);
        return { lock, receipt: lock.collection('operations').doc(key) };
    }

    async acquire(space: string, key: string, fingerprint: string, verifiedFingerprint?: VerifiedFingerprint, attempt: string = randomUUID()) {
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
                const result = operation.get('result') as WriteReceipt | ChromeReceipt | undefined;
                if (result?.status !== 'ok') throw new ServiceError('write_review_required');
                return { receipt: result, recovery: operation.get('recovery') as string };
            }
            if (lease.get('status') === 'pending') throw new ServiceError('write_review_required');
            if (lease.exists || operation.exists) {
                throw new WriteBusyError(writeLockTime((lease.exists ? lease : operation).get('createdAt')));
            }
            tx.create(lock, { key, attempt, status: 'preparing', createdAt: new Date() });
            tx.create(receipt, { fingerprint, attempt, status: 'preparing', createdAt: new Date() });
            return null;
        });
    }

    private change(space: string, key: string, attempt: string, stage: 'preparing' | 'pending',
        edit: (tx: FirebaseFirestore.Transaction, refs: ReturnType<FirestoreWriteJournal['refs']>) => void) {
        const refs = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const [lock, operation] = await tx.getAll(refs.lock, refs.receipt);
            if (!attempt || lock.get('key') !== key || [lock, operation].some(row =>
                row.get('attempt') !== attempt || row.get('status') !== stage)) throw new ServiceError('write_review_required');
            edit(tx, refs);
        });
    }

    prepare(space: string, key: string, evidence: WriteEvidence) {
        return this.change(space, key, evidence.attempt, 'preparing', (tx, { lock, receipt }) => {
            tx.update(lock, { status: 'pending' });
            tx.update(receipt, { ...evidence, status: 'pending' });
        });
    }

    // Only new-format reservations have a unique attempt that fences off
    // delayed prepare/cancel calls. Never time out a possibly dispatched write.
    async outstanding(space: string, now = Date.now()) {
        const lock = this.db.collection(this.collection).doc(space);
        return this.db.runTransaction(async tx => {
            const lease = await tx.get(lock);
            const key = lease.get('key'), attempt = lease.get('attempt');
            if (!lease.exists || typeof key !== 'string' || !/^[\w-]{43}$/.test(key) ||
                typeof attempt !== 'string' || !attempt) return;
            const ref = lock.collection('operations').doc(key);
            const row = await tx.get(ref);
            if (row.get('attempt') !== attempt || row.get('status') !== lease.get('status')) return;
            if (row.get('status') === 'preparing') {
                if (now - (writeLockTime(lease.get('createdAt')) ?? now) >= 120_000) {
                    tx.delete(ref);
                    tx.delete(lock);
                }
                return;
            }
            if (row.get('status') !== 'pending') return;
            const evidence: WriteEvidence = { attempt, scope: row.get('scope'), before: row.get('before'),
                after: row.get('after'), recovery: row.get('recovery') };
            if (!Object.values(evidence).every(value => typeof value === 'string' && value) ||
                evidence.before === evidence.after) return;
            return { key, evidence };
        });
    }

    completeChrome(space: string, key: string, evidence: WriteEvidence) {
        const { lock, receipt } = this.refs(space, key);
        return this.db.runTransaction(async tx => {
            const [lease, operation] = await tx.getAll(lock, receipt);
            if (lease.get('key') !== key || lease.get('attempt') !== evidence.attempt ||
                lease.get('status') !== 'pending' || operation.get('status') !== 'pending' ||
                Object.entries(evidence).some(([field, value]) => operation.get(field) !== value)) {
                throw new ServiceError('write_review_required');
            }
            const result: ChromeReceipt = { status: 'ok', space_id: space, writer: 'chrome', snapshot_version: evidence.after };
            tx.update(receipt, { result, status: 'verified', verifiedAt: new Date() });
            tx.delete(lock);
        });
    }

    complete(space: string, key: string, result: WriteReceipt, expected: WriteEvidence, watch: Watch) {
        const { lock, receipt } = this.refs(space, key);
        const target = lock.collection('targets').doc(watch.target);
        return this.db.runTransaction(async tx => {
            const [lease, operation, previous] = await tx.getAll(lock, receipt, target);
            if (lease.get('key') !== key || lease.get('attempt') !== expected.attempt ||
                lease.get('status') !== 'pending' || operation.get('status') !== 'pending' ||
                Object.entries(expected).some(([field, value]) => operation.get(field) !== value)) {
                throw new ServiceError('write_review_required');
            }
            // Only the newest MCP operation for each property remains responsible for it.
            const deletion = watch.fields.includes('deletion');
            const owners = deletion || watch.fields.includes('presence') ? {} : { ...previous.get('owners') };
            for (const field of watch.fields) owners[field] = key;
            tx.set(target, { owners });
            const now = Date.now();
            tx.update(receipt, { result, status: 'verified', verifiedAt: new Date(now), watch,
                nextVerifyAt: new Date(now + watchDelays[0]), protectedUntil: new Date(now + watchLifetime(deletion)) });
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

    cancel(space: string, key: string, attempt: string) {
        return this.change(space, key, attempt, 'preparing', (tx, { lock, receipt }) => {
            tx.delete(receipt);
            tx.delete(lock);
        });
    }

}
