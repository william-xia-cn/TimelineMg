import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Google } from './google.js';
import { pilotSubject, CODEX_CLIENT } from './issuer.js';
import type { PilotWriteGrant } from './pilot-write-config.js';
import { detailInput, snapshotDigest, spaceInput } from './tasks.js';
import { requireSpace, ServiceError, type Caller, type CredentialVault, type Space, type Store } from './types.js';
import type { WriteJournal, WriteReceipt } from './write-journal.js';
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
function decode(bytes: Buffer): Snapshot {
    try { return snapshot.parse(JSON.parse(bytes.toString('utf8'))); }
    catch { throw new ServiceError('invalid_sync_document'); }
}

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, item]) => JSON.stringify(key) + ':' + stableJson(item)).join(',') + '}';
    return JSON.stringify(value);
}

// Keep this compatible with Chrome's v1 sync hash; it is not used for integrity or authorization.
function syncHash(record: object) {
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
    let recovery: object;
    if (command.kind === 'delete') {
        if (!previous) throw new ServiceError('task_not_found');
        assertWritable(previous.record, false);
        const tomb = { table: 'tasks', id: taskId, deleted_at: now,
            last_synced_hash: syncHash(previous.record), source_device_id: 'cloud-mcp' };
        doc.tombstones[key] = tomb;
        delete doc.entities[key];
        recovery = { kind: command.kind, taskId, tomb };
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
            recovery = { kind: command.kind, taskId, record };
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
            recovery = { kind: command.kind, taskId, patch: changes };
        }
        const hash = syncHash(record);
        doc.entities[key] = { ...previous, key, id: taskId, table: 'tasks', record, hash, last_synced_hash: hash,
            dirty: false, updated_at: now, source_device_id: 'cloud-mcp' };
    }
    doc.cloud_updated_at = now;
    doc.manifest = { ...doc.manifest, entity_count: Object.keys(doc.entities).length,
        tombstone_count: Object.keys(doc.tombstones).length, updated_at: now };
    return { taskId, recovery: { ...recovery, baseRecordHash } };
}

function assertWritable(record: Record<string, unknown>, progressOnly: boolean) {
    const managebac = record.source === 'managebac' || record.source_type === 'managebac_ics' ||
        (record.readonly === true && !!record.managebac_subject);
    if (managebac && progressOnly) return;
    if (managebac || record.readonly === true || (record.source != null && record.source !== 'manual') ||
        (record.source_type != null && record.source_type !== 'manual')) throw new ServiceError('source_task_readonly');
}

export class TaskWrites {
    constructor(private readonly grants: ReadonlyMap<string, PilotWriteGrant>, private readonly store: Store,
        private readonly google: Pick<Google, 'refresh' | 'findSyncFile' | 'downloadSyncFile' | 'syncFileContent' | 'replaceBoundSyncFile'>,
        private readonly vault: CredentialVault, private readonly journal: WriteJournal,
        private readonly now = () => new Date().toISOString(), private readonly writeLogger?: WriteLogger) {}

    private async authorize(caller: Caller, id: string) {
        const pin = this.grants.get(id);
        if (caller.clientId !== CODEX_CLIENT || !pin || pin.subject !== caller.subject) throw new ServiceError('access_denied');
        const space: Space | null = await this.store.getSpace(id);
        const granted = requireSpace(space, caller, 'tasks.read');
        const binding = granted.binding;
        if (granted.id !== id || !binding || binding.fileId !== pin.fileId || pilotSubject(binding.googleSubject) !== caller.subject ||
            binding.googleSubject !== granted.googleSubject) throw new ServiceError('access_denied');
        return { space: granted, binding };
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

    private async verifyReplay(caller: Caller, command: Command, space: Space, binding: NonNullable<Space['binding']>, receipt: WriteReceipt) {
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
        return { ...receipt, replayed: true };
    }

    private async write(caller: Caller, command: Command) {
        const started = performance.now();
        const spaceId = command.input.space_id;
        const phase = <T>(name: WritePhase, run: () => Promise<T>) =>
            observeWritePhase(spaceId, command.kind, name, run, this.writeLogger);
        const remaining = () => Math.floor(recoveryDeadlineMs - (performance.now() - started));
        const { space, binding } = await this.authorize(caller, spaceId);
        const key = snapshotDigest(stableJson([caller.subject, caller.clientId, space.generation, binding.fileId, command.input.idempotency_key]));
        // A verified delete necessarily matched its recorded pre-write snapshot. Reconstruct that request so old receipts still work.
        const verifiedFingerprint = command.kind === 'delete' ? (before: string) =>
            snapshotDigest(stableJson({ ...command, input: { ...command.input, expected_snapshot_version: before } })) : undefined;
        const replay = await phase('acquire', () =>
            this.journal.acquire(spaceId, key, snapshotDigest(stableJson(command)), verifiedFingerprint));
        if (replay) return this.verifyReplay(caller, command, space, binding, replay);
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
            const evidence = { before, after, recovery: encrypted };
            const assertCurrentBinding = async () => {
                const current = await this.authorize(caller, spaceId);
                if (current.space.generation !== space.generation || current.binding.fileId !== binding.fileId) {
                    throw new ServiceError('connection_changed');
                }
            };
            pending = true;
            await phase('prepare', () => this.journal.prepare(spaceId, key, evidence));
            try {
                await phase('preflight', async () => {
                    await assertCurrentBinding();
                    const head = await this.google.syncFileContent(binding.fileId, access);
                    if (head.revision !== base.revision || head.checksum !== base.checksum) throw new ServiceError('snapshot_conflict');
                });
            } catch (error) {
                await this.journal.cancelBeforeUpload(spaceId, key);
                throw new ConfirmedNotSent(error);
            }
            // The check is not an atomic precondition on Drive. Never retry a possibly dispatched upload.
            let verified: Buffer;
            let recovered = false;
            try {
                await phase('upload', () => this.google.replaceBoundSyncFile(binding.fileId, access, candidate));
                verified = await phase('read_back', () => this.google.downloadSyncFile(binding.fileId, access));
            } catch (error) {
                if (!transientDriveFailure(error) || remaining() <= 0) throw error;
                verified = await phase('recovery_read', async () => {
                    await assertCurrentBinding();
                    const budget = Math.min(recoveryReadLimitMs, remaining());
                    if (budget <= 0) throw new ServiceError('write_review_required');
                    return this.google.downloadSyncFile(binding.fileId, access, AbortSignal.timeout(budget));
                });
                recovered = true;
            }
            await phase('compare', async () => {
                if (!candidate.equals(verified)) throw new ServiceError('write_review_required');
                if (recovered) {
                    await assertCurrentBinding();
                    if (remaining() <= 0) throw new ServiceError('write_review_required');
                }
            });
            const receipt = { status: 'ok' as const, space_id: spaceId, task_id: taskId,
                snapshot_version: after, cloud_updated_at: now };
            try {
                await phase('complete', () => this.journal.complete(spaceId, key, receipt, evidence));
            } catch (error) {
                // Only return success if the original atomic commit already succeeded.
                if (remaining() <= 0 || !await phase('confirm_receipt', async () => {
                    await assertCurrentBinding();
                    return remaining() > 0 && await this.journal.confirmed(spaceId, key, receipt);
                })) throw error;
            }
            return { ...receipt, replayed: false };
        } catch (error) {
            if (error instanceof ConfirmedNotSent) throw error.cause;
            if (pending) throw new ServiceError('write_review_required');
            await this.journal.cancel(spaceId, key);
            throw error;
        }
    }
}

class ConfirmedNotSent extends Error {
    constructor(override readonly cause: unknown) { super('write_not_sent'); }
}

function transientDriveFailure(error: unknown) {
    return error instanceof ServiceError &&
        ['upstream_timeout', 'upstream_unavailable', 'drive_unavailable'].includes(error.reason);
}
