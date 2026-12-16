import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { ServiceError } from '../src/types.js';
import { FirestoreWriteJournal, WriteBusyError } from '../src/write-journal.js';
import { runWriteLockScan } from '../src/write-lock-scan.js';
import { observeTaskWrite, STALE_WRITE_LOCK_MS, type WriteLogger } from '../src/write-observability.js';

const now = 1_798_000_000_000;
const capture = () => {
    const events: Parameters<WriteLogger>[0][] = [];
    const log: WriteLogger = event => events.push(event);
    return { events, log };
};

test('result events allowlist fields and error reasons without leaking inputs, receipts or upstream errors', async () => {
    const { events, log } = capture();
    const writes = [false, true];
    for (const replayed of writes) {
        const receipt = { replayed, task_id: 'private-task-id', title: 'private-title', snapshot_version: 'private-snapshot' };
        assert.equal(await observeTaskWrite('pilot-a', 'create', async () => receipt, log, () => now), receipt);
    }
    const hidden = new ServiceError('private-bearer-and-error-message');
    await assert.rejects(observeTaskWrite('private-account-id', 'update', async () => { throw hidden; }, log, () => now), hidden);
    assert.deepEqual(events, [
        { event: 'task_write_result', pilot_space: 'pilot-a', operation: 'create', severity: 'INFO', duration_ms: 0, outcome: 'verified' },
        { event: 'task_write_result', pilot_space: 'pilot-a', operation: 'create', severity: 'INFO', duration_ms: 0, outcome: 'replayed' },
        { event: 'task_write_result', pilot_space: 'unknown', operation: 'update', severity: 'WARNING',
            duration_ms: 0, outcome: 'failed', reason: 'service_unavailable' }
    ]);
    assert.doesNotMatch(JSON.stringify(events), /private-/);
    const verified = { replayed: false };
    assert.equal(await observeTaskWrite('pilot-a', 'create', async () => verified, () => { throw Error('sink failed'); }), verified);
});

test('review required alerts immediately; busy alerts at the durable blocker age, not on mere contention', async () => {
    const { events, log } = capture();
    const journal = (leaseExists: boolean, createdAt: unknown, status: string) => new FirestoreWriteJournal({
        collection: () => ({ doc: () => ({ collection: () => ({ doc: () => ({}) }) }) }),
        runTransaction: async (action: (tx: object) => Promise<unknown>) => action({
            getAll: () => [
                { exists: leaseExists, get: (key: string) => leaseExists ? ({ status, createdAt })[key as 'status' | 'createdAt'] : undefined },
                { exists: !leaseExists, get: (key: string) => !leaseExists ? ({ fingerprint: 'synthetic', status, createdAt })[key as 'status' | 'createdAt'] : undefined }
            ]
        })
    } as unknown as Firestore);
    async function attempt(lease: boolean, createdAt: unknown, state: string, reason: string) {
        await assert.rejects(observeTaskWrite('pilot-b', 'delete', async () => {
            await journal(lease, createdAt, state).acquire('pilot-b', 'synthetic', 'synthetic');
            return { replayed: false };
        }, log, () => now), { reason });
    }
    await attempt(true, Timestamp.fromMillis(now), 'pending', 'write_review_required');
    await attempt(true, Timestamp.fromMillis(now - STALE_WRITE_LOCK_MS + 1), 'preparing', 'write_busy');
    await attempt(true, Timestamp.fromMillis(now - STALE_WRITE_LOCK_MS), 'preparing', 'write_busy');
    await attempt(false, new Date(now - STALE_WRITE_LOCK_MS), 'preparing', 'write_busy');
    const unknown = new WriteBusyError();
    await assert.rejects(observeTaskWrite('pilot-b', 'delete', async () => { throw unknown; }, log, () => now), unknown);
    assert.deepEqual(events.map(x => [x.severity, x.reason, x.alert, x.age_seconds]), [
        ['ERROR', 'write_review_required', 'review_required', undefined],
        ['INFO', 'write_busy', undefined, 299],
        ['ERROR', 'write_busy', 'persistent_busy', 300],
        ['ERROR', 'write_busy', 'persistent_busy', 300],
        ['INFO', 'write_busy', undefined, undefined]
    ]);
});

test('idle scanner only reads fixed pilot locks using a projection; stale and invalid locks are not mutated', async () => {
    const { events, log } = capture();
    const sample = [
        { id: 'pilot-a', status: 'preparing', createdAt: Timestamp.fromMillis(now - STALE_WRITE_LOCK_MS) },
        { id: 'pilot-b', status: 'pending', createdAt: Timestamp.fromMillis(now - 60 * 60 * 1000) },
        { id: 'pilot-c', status: 'pending', createdAt: Timestamp.fromMillis(now - 10 * 1000) }
    ];
    let reads = 0;
    const db = {
        collection(name: string) {
            assert.equal(name, 'timewhereMcpWriteLocks');
            return { doc: (id: string) => ({ id }) };
        },
        async getAll(...args: unknown[]) {
            reads++;
            assert.deepEqual(args, [{id:'pilot-a'}, {id:'pilot-b'}, {id:'pilot-c'}, { fieldMask: ['status', 'createdAt'] }]);
            return sample.map(({ id, ...fields }) => ({ id, exists: true, get: (key: keyof typeof fields) => {
                assert.ok(key === 'status' || key === 'createdAt');
                return fields[key];
            } }));
        }
    } as unknown as Firestore;
    assert.equal(await runWriteLockScan(db, log, () => now), true);
    assert.equal(reads, 1);
    assert.deepEqual(events, [
        { severity: 'ERROR', event: 'write_lock_alert', pilot_space: 'pilot-a', lock_state: 'preparing', reason: 'stale_write_lock', age_seconds: 300 },
        { severity: 'ERROR', event: 'write_lock_alert', pilot_space: 'pilot-b', lock_state: 'pending', reason: 'stale_write_lock', age_seconds: 3600 },
        { severity: 'INFO', event: 'write_lock_scan', alert_count: 2 }
    ]);
    sample[2].status = 'private-invalid-state';
    events.length = 0;
    assert.equal(await runWriteLockScan(db, log, () => now), true);
    assert.ok(events.some(event => event.reason === 'invalid_lock_metadata' && event.lock_state === 'unknown'));
    assert.doesNotMatch(JSON.stringify(events), /private-/);
    assert.equal(sample[0].status, 'preparing');
    assert.equal(sample[1].status, 'pending');
});

test('no locks is distinguished from a failed scan without logging backend details', async () => {
    const { events, log } = capture();
    const db = (getAll: () => Promise<unknown>) => ({
        collection: () => ({ doc: (id: string) => ({ id }) }), getAll
    }) as unknown as Firestore;
    assert.equal(await runWriteLockScan(db(async () => [{ exists: false }]), log, () => now), true);
    assert.equal(await runWriteLockScan(db(async () => { throw Error('private-upstream-detail'); }), log, () => now), false);
    assert.deepEqual(events, [
        { severity: 'INFO', event: 'write_lock_scan', alert_count: 0 },
        { severity: 'ERROR', event: 'write_lock_scan', reason: 'scan_failed' }
    ]);
});
