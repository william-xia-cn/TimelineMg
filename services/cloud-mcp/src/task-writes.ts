import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Google } from './google.js';
import { pilotSubject, CODEX_CLIENT } from './issuer.js';
import type { PilotWriteGrant } from './pilot-write-config.js';
import { detailInput, snapshotDigest, spaceInput } from './tasks.js';
import { requireSpace, ServiceError, type Caller, type CredentialVault, type Space, type Store } from './types.js';
import type { WriteJournal, Replay } from './write-journal.js';
import { digest, inspect, recoverySchema, stableJson, updateEvidence, watchedFields, type Recovery } from './write-protection.js';
import { observeTaskWrite, observeWritePhase, type WriteLogger, type WritePhase } from './write-observability.js';

const fields = { idempotency_key: z.string().min(1).max(128) };
const version = { expected_snapshot_version: z.string().regex(/^[A-Za-z0-9_-]{43}$/) };
const title = z.string().trim().min(1).max(200);
const notes = z.string().max(4096).optional().describe('Task notes as plain text, including links. On update, omit to preserve or send an empty string to clear.');
const defaultDuration = 45;
const recoveryDeadlineMs = 40000;
const recoveryReadLimitMs = 5000;
const duration = z.number().int().min(5).max(480).optional()
    .describe('Planned duration in whole minutes. On create, omit for 45 minutes; on update, omit to preserve.');
const scheduleTime = z.string().length(5).regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable().optional()
    .describe('Local clock time in 24-hour HH:mm (e.g. 09:00 for 9 AM Beijing time). No UTC conversion or date changes. On update, omit to preserve or send null to clear.');
const date = z.iso.date().nullable();
const dateFields = {
    start_date: date.optional().describe('Start date; if only this date is provided and the due date is empty, use the same date.'),
    due_date: date.optional().describe('Due date; if only this date is provided and the start date is empty, use the same date.')
};
const progress = z.enum(['not_started', 'in_progress', 'completed']);
const id = z.union([z.string().min(1).max(160), z.number().int().safe()]);
export const createTaskInput = spaceInput.extend({ ...fields, title, plan_id: id, notes, duration,
    schedule_time: scheduleTime, ...dateFields });
export const patchTaskInput = detailInput.extend({ ...fields, ...version, patch: z.strictObject({
    title: title.optional(), progress: progress.optional(), plan_id: id.optional(), notes, duration,
    schedule_time: scheduleTime, ...dateFields
}).refine(p => Object.keys(p).length > 0) });
export const transitionInput = detailInput.extend({ ...fields, ...version });
export const deleteTaskInput = transitionInput.extend({ user_confirmed: z.literal(true) });
type Command = { kind: 'create'; input: z.infer<typeof createTaskInput> } |
    { kind: 'update'; input: z.infer<typeof patchTaskInput> } |
    { kind: 'delete'; input: z.infer<typeof deleteTaskInput> };

const row = z.looseObject({ key: z.string(), table: z.string(), id: z.string(), record: z.record(z.string(), z.unknown()) });
const dict = z.record(z.string(), z.unknown());
const snapshot = z.looseObject({ schema: z.literal('timewhere-sync-v1'), version: z.literal(1),
    manifest: dict, entities: dict, tombstones: dict });
type Snapshot = z.infer<typeof snapshot>;
export function decode(bytes: Buffer): Snapshot {
    try { return snapshot.parse(JSON.parse(bytes.toString('utf8'))); }
    catch { throw new ServiceError('invalid_sync_document'); }
}

export function taskTarget(doc: Snapshot, taskId: string) {
    const key = 'tasks:' + taskId;
    return { record: entity(doc, key, 'tasks')?.record, tomb: doc.tombstones[key] };
}

// Keep this compatible with Chrome's v1 sync hash; it is not used for integrity or authorization.
export function syncHash(record: object) {
    const json = stableJson(record);
    let hash = 0x811c9dc5;
    for (let index = 0; index < json.length; index++) hash = Math.imul(hash ^ json.charCodeAt(index), 0x01000193);
    return 'fnv1a:' + (hash >>> 0).toString(16).padStart(8, '0');
}

function entity(doc: Snapshot, key: string, table: string) {
    if (!Object.hasOwn(doc.entities, key)) return undefined;
    const value = row.safeParse(doc.entities[key]);
    if (!value.success || value.data.key !== key || value.data.table !== table ||
        table + ':' + value.data.id !== key || !id.safeParse(value.data.record.id).success ||
        String(value.data.record.id) !== value.data.id) throw new ServiceError('invalid_sync_document');
    return value.data;
}

function activePlan(doc: Snapshot, planId: string | number) {
    const key = 'plans:' + planId;
    const plan = entity(doc, key, 'plans');
    if (!plan || plan.record.id !== planId || Object.hasOwn(doc.tombstones, key)) throw new ServiceError('plan_not_found');
    return plan.record;
}

function planChange(doc: Snapshot, task: Record<string, unknown>, planId: string | number) {
    const plan = activePlan(doc, planId);
    if (planId === task.plan_id) return {};
    const belongsToPlan = (table: string, itemId: unknown) => {
        const parsed = id.safeParse(itemId);
        if (!parsed.success) return false;
        const key = table + ':' + parsed.data;
        const item = entity(doc, key, table);
        return !Object.hasOwn(doc.tombstones, key) && item?.record.id === parsed.data && item.record.plan_id === planId;
    };
    // Do not silently drop attachments that belong to another plan.
    if ((task.bucket_id != null && !belongsToPlan('buckets', task.bucket_id)) ||
        (task.labels != null && (!Array.isArray(task.labels) || !task.labels.every(label => belongsToPlan('labels', label))))) {
        throw new ServiceError('plan_attachment_conflict');
    }
    return { subject: plan.subject ?? null, subject_in_matrixview: plan.subject_in_matrixview ?? null };
}

function dateChanges(input: { start_date?: string | null; due_date?: string | null }, previous?: Record<string, unknown>) {
    const empty = (value: unknown) => value == null || value === '';
    let { start_date, due_date } = input;
    if (start_date === undefined && typeof due_date === 'string' && empty(previous?.start_date)) start_date = due_date;
    if (due_date === undefined && typeof start_date === 'string' && empty(previous?.due_date) && empty(previous?.deadline)) {
        due_date = start_date;
    }
    return {
        ...(start_date !== undefined ? { start_date } : {}),
        ...(due_date !== undefined ? { due_date, deadline: due_date } : {})
    };
}

function mutate(doc: Snapshot, command: Command, now: string) {
    const taskId = command.kind === 'create' ? randomUUID() : command.input.task_id;
    const key = 'tasks:' + taskId;
    if (Object.hasOwn(doc.tombstones, key)) throw new ServiceError('task_deleted');
    const previous = entity(doc, key, 'tasks');
    const baseRecordHash = snapshotDigest(stableJson(previous?.record ?? null));
    let recovery: Recovery;
    if (command.kind === 'delete') {
        if (!previous) throw new ServiceError('task_not_found');
        assertWritable(previous.record, false);
        const tomb = { table: 'tasks', id: taskId, deleted_at: now,
            last_synced_hash: syncHash(previous.record), source_device_id: 'cloud-mcp' };
        doc.tombstones[key] = tomb;
        delete doc.entities[key];
        recovery = { kind: command.kind, taskId, tomb, baseRecordHash };
    } else {
        let record: Record<string, unknown>;
        if (command.kind === 'create') {
            const { plan_id } = command.input;
            const plan = activePlan(doc, plan_id);
            if (previous) throw new ServiceError('task_id_conflict');
            record = { id: taskId, title: command.input.title, plan_id,
                start_date: null, due_date: null, deadline: null, ...dateChanges(command.input),
                subject: plan.subject ?? null, bucket_id: null, arranged_date: null,
                progress: 'not_started', status: 'pending', completed_at: null, priority: 'medium', source: 'manual',
                readonly: false, notes: command.input.notes ?? '', labels: [], checklist: [],
                schedule_time: command.input.schedule_time ?? null,
                duration: command.input.duration ?? defaultDuration,
                created_at: now, updated_at: now };
            recovery = { kind: command.kind, taskId, record, baseRecordHash };
        } else {
            if (!previous) throw new ServiceError('task_not_found');
            const patch = command.input.patch;
            assertWritable(previous.record, Object.keys(patch).every(field => field === 'progress'));
            const changes = { ...patch, ...(patch.plan_id !== undefined ? planChange(doc, previous.record, patch.plan_id) : {}),
                ...dateChanges(patch, previous.record),
                ...(patch.progress ? { status: patch.progress === 'not_started' ? 'pending' : patch.progress,
                    completed_at: patch.progress === 'completed' ? previous.record.completed_at ?? now : null } : {}),
                updated_at: now };
            record = { ...previous.record, ...changes };
            recovery = { ...updateEvidence(taskId, previous.record, changes), baseRecordHash };
        }
        const hash = syncHash(record);
        doc.entities[key] = { ...previous, key, id: taskId, table: 'tasks', record, hash, last_synced_hash: hash,
            dirty: false, updated_at: now, source_device_id: 'cloud-mcp' };
    }
    doc.cloud_updated_at = now;
    doc.manifest = { ...doc.manifest, entity_count: Object.keys(doc.entities).length,
        tombstone_count: Object.keys(doc.tombstones).length, updated_at: now };
    return { taskId, recovery };
}

function assertWritable(record: Record<string, unknown>, progressOnly: boolean) {
    const managebac = record.source === 'managebac' || record.source_type === 'managebac_ics' ||
        (record.readonly === true && !!record.managebac_subject);
    if (managebac && progressOnly) return;
    if (managebac || record.readonly === true || (record.source != null && record.source !== 'manual') ||
        (record.source_type != null && record.source_type !== 'manual')) throw new ServiceError('source_task_readonly');
}

export async function authorizeWrite(grants: ReadonlyMap<string, PilotWriteGrant>, store: Store, caller: Caller, id: string) {
    const pin = grants.get(id);
    if (caller.clientId !== CODEX_CLIENT || !pin || pin.subject !== caller.subject) throw new ServiceError('access_denied');
    const space = requireSpace(await store.getSpace(id), caller, 'tasks.read');
    const binding = space.binding;
    if (space.id !== id || !binding || binding.fileId !== pin.fileId || pilotSubject(binding.googleSubject) !== caller.subject ||
        binding.googleSubject !== space.googleSubject) throw new ServiceError('access_denied');
    return { space, binding };
}

export function watchScope(space: Space) {
    return digest([space.id, space.ownerSubject, space.generation, space.binding?.fileId]);
}

export class TaskWrites {
    constructor(private readonly grants: ReadonlyMap<string, PilotWriteGrant>, private readonly store: Store,
        private readonly google: Pick<Google, 'refresh' | 'findSyncFile' | 'downloadSyncFile' | 'syncFileContent' | 'replaceBoundSyncFile'>,
        private readonly vault: CredentialVault, private readonly journal: WriteJournal,
        private readonly now = () => new Date().toISOString(), private readonly writeLogger?: WriteLogger,
        private readonly recover?: (spaceId: string) => Promise<void>) {}

    private async authorize(caller: Caller, id: string) {
        return authorizeWrite(this.grants, this.store, caller, id);
    }

    async availableSpace(caller: Caller): Promise<string | undefined> {
        if (caller.clientId !== CODEX_CLIENT) return;
        for (const [id, pin] of this.grants) {
            if (pin.subject !== caller.subject) continue;
            try { await this.authorize(caller, id); return id; }
            catch (error) { if (!(error instanceof ServiceError && error.reason === 'access_denied')) throw error; }
        }
    }

    async plans(caller: Caller, spaceId: string) {
        const { space, binding } = await this.authorize(caller, spaceId);
        const access = await this.google.refresh(await this.vault.decrypt(spaceId, binding.encryptedRefreshToken));
        if ((await this.google.findSyncFile(access)).id !== binding.fileId) throw new ServiceError('sync_document_binding_changed');
        const doc = decode(await this.google.downloadSyncFile(binding.fileId, access));
        const current = await this.authorize(caller, spaceId);
        if (current.space.generation !== space.generation) throw new ServiceError('connection_changed');
        function items(table: string) {
            return Object.keys(doc.entities).filter(key => key.startsWith(table + ':') && !Object.hasOwn(doc.tombstones, key))
                .map(key => {
                    const record = entity(doc, key, table)!.record;
                    return { id: record.id, name: typeof record.name === 'string' ? record.name.slice(0, 200) : '',
                        ...(table === 'plans' ? {} : { plan_id: id.safeParse(record.plan_id).data ?? null }) };
                });
        }
        return { status: 'ok', space_id: spaceId, plans: items('plans'), buckets: items('buckets'), labels: items('labels') };
    }

    execute(caller: Caller, command: Command) {
        return observeTaskWrite(command.input.space_id, command.kind, () => this.write(caller, command), this.writeLogger);
    }

    private async verifyReplay(caller: Caller, command: Command, space: Space, binding: NonNullable<Space['binding']>,
        operationKey: string, { receipt, recovery }: Replay) {
        if ('writer' in receipt) throw new ServiceError('idempotency_conflict');
        const access = await this.google.refresh(await this.vault.decrypt(space.id, binding.encryptedRefreshToken));
        if ((await this.google.findSyncFile(access)).id !== binding.fileId) throw new ServiceError('sync_document_binding_changed');
        const doc = decode(await this.google.downloadSyncFile(binding.fileId, access));
        const current = await this.authorize(caller, space.id);
        if (current.space.generation !== space.generation || current.binding.fileId !== binding.fileId) {
            throw new ServiceError('connection_changed');
        }

        const key = 'tasks:' + receipt.task_id;
        const tombstoned = Object.hasOwn(doc.tombstones, key);
        if (command.kind === 'delete') {
            if (!tombstoned || Object.hasOwn(doc.entities, key)) throw new ServiceError('replay_delete_not_confirmed');
        } else if (tombstoned || !entity(doc, key, 'tasks')) {
            throw new ServiceError('replay_task_missing');
        }
        if (receipt.space_id !== space.id || (command.kind !== 'create' && receipt.task_id !== command.input.task_id)) {
            throw new ServiceError('write_review_required');
        }
        const op = recoverySchema.parse(JSON.parse(await this.vault.decrypt('task-write:' + space.id + ':' + operationKey, recovery)));
        if (op.kind !== command.kind || op.taskId !== receipt.task_id) throw new ServiceError('write_review_required');
        if (inspect(op, taskTarget(doc, receipt.task_id)) !== 'intact') {
            throw new ServiceError(op.kind === 'delete' ? 'replay_delete_not_confirmed' : 'replay_task_changed');
        }
        return { ...receipt, replayed: true };
    }

    private async write(caller: Caller, command: Command) {
        const started = performance.now();
        const spaceId = command.input.space_id;
        const phase = <T>(name: WritePhase, run: () => Promise<T>) =>
            observeWritePhase(spaceId, command.kind, name, run, this.writeLogger);
        const remaining = () => Math.floor(recoveryDeadlineMs - (performance.now() - started));
        if (this.recover) {
            await this.authorize(caller, spaceId);
            await this.recover(spaceId);
        }
        const { space, binding } = await this.authorize(caller, spaceId);
        const key = snapshotDigest(stableJson([caller.subject, caller.clientId, space.generation, binding.fileId, command.input.idempotency_key]));
        // A verified delete necessarily matched its recorded pre-write snapshot. Reconstruct that request so old receipts still work.
        const verifiedFingerprint = command.kind === 'delete' ? (before: string) =>
            snapshotDigest(stableJson({ ...command, input: { ...command.input, expected_snapshot_version: before } })) : undefined;
        const attempt = randomUUID();
        const replay = await phase('acquire', () =>
            this.journal.acquire(spaceId, key, snapshotDigest(stableJson(command)), verifiedFingerprint, attempt));
        if (replay) return this.verifyReplay(caller, command, space, binding, key, replay);
        let pending = false;
        try {
            const access = await this.google.refresh(await this.vault.decrypt(spaceId, binding.encryptedRefreshToken));
            if ((await this.google.findSyncFile(access)).id !== binding.fileId) throw new ServiceError('sync_document_binding_changed');
            const base = await this.google.syncFileContent(binding.fileId, access);
            const original = await this.google.downloadSyncFile(binding.fileId, access);
            if (createHash('md5').update(original).digest('hex') !== base.checksum) throw new ServiceError('snapshot_conflict');
            const before = snapshotDigest(original);
            if (command.kind !== 'create' && before !== command.input.expected_snapshot_version) throw new ServiceError('snapshot_conflict');
            const doc = decode(original);
            const now = this.now();
            const { taskId, recovery } = mutate(doc, command, now);
            const candidate = Buffer.from(JSON.stringify(doc));
            const after = snapshotDigest(candidate);
            const encrypted = await this.vault.encrypt('task-write:' + spaceId + ':' + key, JSON.stringify(recovery));
            const evidence = { before, after, recovery: encrypted, scope: watchScope(space), attempt };
            const assertCurrentBinding = async () => {
                const current = await this.authorize(caller, spaceId);
                if (current.space.generation !== space.generation || current.binding.fileId !== binding.fileId) {
                    throw new ServiceError('connection_changed');
                }
            };
            await phase('preflight', async () => {
                await assertCurrentBinding();
                const head = await this.google.syncFileContent(binding.fileId, access);
                if (head.revision !== base.revision || head.checksum !== base.checksum) throw new ServiceError('snapshot_conflict');
            });
            pending = true;
            await phase('prepare', () => this.journal.prepare(spaceId, key, evidence));
            // The check is not an atomic precondition on Drive. Never retry a possibly dispatched upload.
            let verified: Buffer;
            let acknowledged = false;
            let uploadRevision: string | undefined;
            try {
                uploadRevision = await phase('upload', () => this.google.replaceBoundSyncFile(binding.fileId, access, candidate));
                acknowledged = true;
                verified = await phase('read_back', () => this.google.downloadSyncFile(binding.fileId, access));
            } catch (error) {
                if (!transientDriveFailure(error) || remaining() <= 0) throw error;
                verified = await phase('recovery_read', async () => {
                    await assertCurrentBinding();
                    const budget = Math.min(recoveryReadLimitMs, remaining());
                    if (budget <= 0) throw new ServiceError('write_review_required');
                    return this.google.downloadSyncFile(binding.fileId, access, AbortSignal.timeout(budget));
                });
            }
            const scope = watchScope(space);
            const { receipt, watch } = await phase('compare', async () => {
                const exact = candidate.equals(verified);
                const observed = exact ? doc : decode(verified);
                if (!exact) {
                    const target = taskTarget(observed, taskId);
                    if (inspect(recovery, target) !== 'intact' ||
                        (recovery.kind === 'create' && digest(target.record) !== digest(recovery.record))) {
                        throw new ServiceError('write_review_required');
                    }
                    // A timeout may leave a request in flight. Matching values alone cannot prove dispatch.
                    if (!acknowledged && recovery.kind === 'update' &&
                        (digest(target.record) !== digest(taskTarget(doc, taskId).record) ||
                         digest(target.record) === recovery.baseRecordHash ||
                         entity(observed, 'tasks:' + taskId, 'tasks')?.source_device_id !== 'cloud-mcp')) {
                        throw new ServiceError('write_review_required');
                    }
                }
                if (typeof observed.cloud_updated_at !== 'string' || !Number.isFinite(Date.parse(observed.cloud_updated_at))) {
                    throw new ServiceError('write_review_required');
                }
                await assertCurrentBinding();
                if (remaining() <= 0) throw new ServiceError('write_review_required');
                return {
                    receipt: { status: 'ok' as const, space_id: spaceId, task_id: taskId,
                        snapshot_version: exact ? after : snapshotDigest(verified), cloud_updated_at: observed.cloud_updated_at },
                    watch: { scope, target: digest([scope, taskId]), fields: watchedFields(recovery),
                        ...(uploadRevision ? { uploadRevision } : {}), confirmation: exact ? 'snapshot' as const : 'target' as const }
                };
            });
            try {
                await phase('complete', () => this.journal.complete(spaceId, key, receipt, evidence, watch));
            } catch (error) {
                // Only return success if the original atomic commit already succeeded.
                if (remaining() <= 0 || !await phase('confirm_receipt', async () => {
                    await assertCurrentBinding();
                    return remaining() > 0 && await this.journal.confirmed(spaceId, key, receipt);
                })) throw error;
            }
            return { ...receipt, replayed: false };
        } catch (error) {
            if (pending) throw new ServiceError('write_review_required');
            await this.journal.cancel(spaceId, key, attempt);
            throw error;
        }
    }
}

function transientDriveFailure(error: unknown) {
    return error instanceof ServiceError &&
        ['upstream_timeout', 'upstream_unavailable', 'drive_unavailable'].includes(error.reason);
}
