import { pilotSpaceId } from './pilot-config.js';
import { ServiceError } from './types.js';
import { WriteBusyError, writeLockTime } from './write-journal.js';

export const STALE_WRITE_LOCK_MS = 5 * 60 * 1000;
type Operation = 'create' | 'update' | 'delete';
export type WritePhase = 'acquire' | 'prepare' | 'preflight' | 'upload' | 'read_back' | 'compare' |
    'recovery_read' | 'complete' | 'confirm_receipt';
type Outcome = { replayed: boolean };
type WriteEvent = Readonly<{
    severity: 'INFO' | 'WARNING' | 'ERROR';
    event: 'task_write_result' | 'task_write_phase_failure' | 'write_lock_alert' | 'write_lock_scan';
    pilot_space?: string;
    operation?: Operation;
    outcome?: 'verified' | 'replayed' | 'failed';
    reason?: string;
    duration_ms?: number;
    alert?: 'review_required' | 'persistent_busy';
    lock_state?: 'preparing' | 'pending' | 'unknown';
    age_seconds?: number;
    alert_count?: number;
    phase?: WritePhase;
}>;
export type WriteLogger = (event: WriteEvent) => void;
export const jsonWriteLogger: WriteLogger = event => console.log(JSON.stringify(event));

const failureReasons = new Set([
    'access_denied', 'ambiguous_sync_document', 'connection_changed', 'drive_read_denied', 'drive_unavailable',
    'idempotency_conflict', 'invalid_sync_document', 'plan_attachment_conflict', 'plan_not_found', 'reauthorization_required',
    'replay_delete_not_confirmed', 'replay_task_missing', 'replay_task_changed', 'snapshot_conflict', 'source_task_readonly',
    'sync_document_binding_changed', 'sync_document_missing',
    'task_deleted', 'task_id_conflict', 'task_not_found', 'upstream_timeout', 'upstream_unavailable',
    'write_busy', 'write_review_required', 'drive_write_unverified'
]);

function emit(logger: WriteLogger, event: WriteEvent) {
    // A local logging failure must not turn a verified mutation into a retryable operation.
    try { logger(event); } catch { /* Keep the write/scan result independent of the sink. */ }
}

export async function observeWritePhase<T>(spaceId: string, operation: Operation, phase: WritePhase,
    run: () => Promise<T>, logger: WriteLogger = jsonWriteLogger): Promise<T> {
    const started = performance.now();
    try { return await run(); }
    catch (error) {
        const reason = error instanceof ServiceError && failureReasons.has(error.reason) ? error.reason : 'service_unavailable';
        emit(logger, { severity: 'WARNING', event: 'task_write_phase_failure', operation, phase, reason,
            pilot_space: pilotSpaceId.safeParse(spaceId).data ?? 'unknown', duration_ms: Math.round(performance.now() - started) });
        throw error;
    }
}

export async function observeTaskWrite<T extends Outcome>(spaceId: string, operation: Operation, run: () => Promise<T>,
    logger: WriteLogger = jsonWriteLogger, clock = Date.now): Promise<T> {
    const started = clock();
    const scope = { event: 'task_write_result' as const, pilot_space: pilotSpaceId.safeParse(spaceId).data ?? 'unknown', operation };
    const duration = () => Math.max(0, clock() - started);
    try {
        const result = await run();
        emit(logger, { ...scope, severity: 'INFO', duration_ms: duration(), outcome: result.replayed ? 'replayed' : 'verified' });
        return result;
    } catch (error) {
        const reason = error instanceof ServiceError && failureReasons.has(error.reason) ? error.reason : 'service_unavailable';
        const busyAge = error instanceof WriteBusyError && error.sinceMs !== undefined ? Math.max(0, clock() - error.sinceMs) : undefined;
        const alert = reason === 'write_review_required' ? 'review_required'
            : busyAge !== undefined && busyAge >= STALE_WRITE_LOCK_MS ? 'persistent_busy' : undefined;
        emit(logger, { ...scope, severity: alert ? 'ERROR' : reason === 'write_busy' ? 'INFO' : 'WARNING',
            duration_ms: duration(), outcome: 'failed', reason,
            ...(alert ? { alert } : {}), ...(busyAge !== undefined ? { age_seconds: Math.floor(busyAge / 1000) } : {}) });
        throw error;
    }
}

export type LockObservation = { space: string; status: unknown; createdAt: unknown };

export async function scanWriteLocks(read: () => Promise<readonly LockObservation[]>,
    logger: WriteLogger = jsonWriteLogger, clock = Date.now) {
    let locks: readonly LockObservation[];
    try {
        locks = await read();
    } catch {
        emit(logger, { severity: 'ERROR', event: 'write_lock_scan', reason: 'scan_failed' });
        return false;
    }
    const now = clock();
    let count = 0;
    for (const lock of locks) {
        const created = writeLockTime(lock.createdAt);
        const status = lock.status === 'preparing' || lock.status === 'pending' ? lock.status : 'unknown';
        if (created === undefined || created > now || status === 'unknown') {
            emit(logger, { severity: 'ERROR', event: 'write_lock_alert',
                pilot_space: pilotSpaceId.safeParse(lock.space).data ?? 'unknown', lock_state: status, reason: 'invalid_lock_metadata' });
        } else if (now - created >= STALE_WRITE_LOCK_MS) {
            emit(logger, { severity: 'ERROR', event: 'write_lock_alert', pilot_space: pilotSpaceId.safeParse(lock.space).data ?? 'unknown',
                lock_state: status, reason: 'stale_write_lock', age_seconds: Math.floor((now - created) / 1000) });
        } else continue;
        count++;
    }
    emit(logger, { severity: 'INFO', event: 'write_lock_scan', alert_count: count });
    return true;
}
