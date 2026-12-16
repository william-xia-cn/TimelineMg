import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { toolResult } from '../../src/server.js';
import { detailInput, snapshotDigest, spaceInput } from '../../src/tasks.js';
import { requireSpace, ServiceError, type Caller, type Store } from '../../src/types.js';

type TaskRecord = Record<string, unknown>;
export interface SyncEntity {
    key: string;
    table: string;
    id: string;
    record: TaskRecord;
    hash: string;
    last_synced_hash: string;
    dirty: boolean;
    updated_at: string;
    source_device_id: string | null;
}
interface Tombstone {
    table: string;
    id: string;
    deleted_at: string;
    last_synced_hash: string;
    source_device_id: string;
}
export interface SyntheticSnapshot {
    schema: 'timewhere-sync-v1';
    version: 1;
    cloud_updated_at: string;
    entities: Record<string, SyncEntity>;
    tombstones: Record<string, Tombstone>;
    manifest: Record<string, unknown>;
}
type WriteResult = { status: 'ok'; space_id: string; task_id: string; snapshot_version: string; cloud_updated_at: string };
type Receipt = { fingerprint: string; result: WriteResult };

// The snapshot and receipt commit together. This fixture adapter is not a Drive adapter.
export class SyntheticSnapshots {
    private readonly spaces = new Map<string, { bytes: Buffer; receipts: Map<string, Receipt> }>();

    constructor(fixtures: Record<string, SyntheticSnapshot>) {
        for (const [id, doc] of Object.entries(fixtures)) {
            this.spaces.set(id, { bytes: Buffer.from(JSON.stringify(doc)), receipts: new Map() });
        }
    }

    private state(id: string) {
        const space = this.spaces.get(id);
        if (!space) throw new ServiceError('sync_document_missing');
        return space;
    }

    async read(id: string) {
        const bytes = this.state(id).bytes;
        return { doc: JSON.parse(bytes.toString('utf8')) as SyntheticSnapshot, version: snapshotDigest(bytes) };
    }

    bytes(id: string) {
        return Buffer.from(this.state(id).bytes);
    }

    // A v1 client replaces the whole file without consulting MCP receipts.
    legacyUpload(id: string, doc: SyntheticSnapshot) {
        this.state(id).bytes = Buffer.from(JSON.stringify(doc));
    }

    replay(id: string, key: string, fingerprint: string) {
        const receipt = this.state(id).receipts.get(key);
        if (!receipt) return undefined;
        if (receipt.fingerprint !== fingerprint) throw new ServiceError('idempotency_conflict');
        return { ...receipt.result, replayed: true };
    }

    commit(id: string, base: string, doc: SyntheticSnapshot, key: string, fingerprint: string, taskId: string) {
        const replay = this.replay(id, key, fingerprint);
        if (replay) return replay;
        const state = this.state(id);
        if (snapshotDigest(state.bytes) !== base) throw new ServiceError('snapshot_conflict');
        const bytes = Buffer.from(JSON.stringify(doc));
        const result: WriteResult = { status: 'ok', space_id: id, task_id: taskId,
            snapshot_version: snapshotDigest(bytes), cloud_updated_at: doc.cloud_updated_at };
        state.bytes = bytes;
        state.receipts.set(key, { fingerprint, result });
        return { ...result, replayed: false };
    }
}

const key = z.string().min(1).max(128);
const title = z.string().trim().min(1).max(200);
const due = z.iso.date().nullable();
const progress = z.enum(['not_started', 'in_progress', 'completed']);
const expected = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const createInput = spaceInput.extend({ idempotency_key: key, title, due_date: due.optional(),
    plan_id: z.union([z.string().min(1).max(160), z.number().int().safe()]) });
const updateInput = detailInput.extend({ idempotency_key: key, expected_snapshot_version: expected,
    patch: z.strictObject({ title: title.optional(), due_date: due.optional(), progress: progress.optional() })
        .refine(value => Object.keys(value).length > 0) });
const deleteInput = detailInput.extend({ idempotency_key: key, expected_snapshot_version: expected, user_confirmed: z.literal(true) });
type Command = { kind: 'create'; input: z.infer<typeof createInput> }
    | { kind: 'update'; input: z.infer<typeof updateInput> }
    | { kind: 'delete'; input: z.infer<typeof deleteInput> };

function updatedRecord(record: TaskRecord, patch: z.infer<typeof updateInput>['patch'], now: string): TaskRecord {
    return { ...record, ...patch,
        ...('due_date' in patch && Object.hasOwn(record, 'deadline') ? { deadline: patch.due_date } : {}),
        ...(patch.progress ? {
            status: patch.progress === 'not_started' ? 'pending' : patch.progress,
            completed_at: patch.progress === 'completed' ? record.completed_at ?? now : null
        } : {}),
        updated_at: now };
}

export class PrototypeTaskWrites {
    constructor(private readonly store: Store, private readonly snapshots: SyntheticSnapshots,
        private readonly hashRecord: (record: TaskRecord) => string,
        private readonly now = () => new Date().toISOString()) {}

    private async authorized(caller: Caller, id: string) {
        const space = requireSpace(await this.store.getSpace(id), caller, 'tasks.read');
        if (!caller.scopes.includes('tasks.write') ||
            !space.grants.find(grant => grant.clientId === caller.clientId)?.scopes.includes('tasks.write')) {
            throw new ServiceError('access_denied');
        }
        return space;
    }

    async execute(caller: Caller, command: Command) {
        const { space_id: id, idempotency_key } = command.input;
        const space = await this.authorized(caller, id);
        const receiptKey = JSON.stringify([caller.subject, caller.clientId, space.generation, idempotency_key]);
        const fingerprint = snapshotDigest(JSON.stringify(command));
        const replay = this.snapshots.replay(id, receiptKey, fingerprint);
        if (replay) return replay;
        const { doc, version } = await this.snapshots.read(id);
        if (command.kind !== 'create' && command.input.expected_snapshot_version !== version) {
            throw new ServiceError('snapshot_conflict');
        }
        const now = this.now();
        const taskId = command.kind === 'create' ? randomUUID() : command.input.task_id;
        const entityKey = `tasks:${taskId}`;
        if (Object.hasOwn(doc.tombstones, entityKey)) throw new ServiceError('task_deleted');
        const previous = doc.entities[entityKey];
        let record: TaskRecord;
        if (command.kind === 'create') {
            const { plan_id, due_date = null } = command.input;
            const planKey = `plans:${plan_id}`;
            const plan = doc.entities[planKey];
            if (!plan || plan.record.id !== plan_id || Object.hasOwn(doc.tombstones, planKey)) {
                throw new ServiceError('plan_not_found');
            }
            if (previous) throw new ServiceError('task_id_conflict');
            record = { id: taskId, title: command.input.title, plan_id, due_date, start_date: null, bucket_id: null,
                priority: 'medium', progress: 'not_started', status: 'pending', source: 'manual', readonly: false,
                completed_at: null, labels: [], checklist: [], notes: '', duration: 45, created_at: now, updated_at: now };
        } else {
            if (!previous) throw new ServiceError('task_not_found');
            const old = previous.record;
            if (old.readonly === true || old.source === 'managebac' || old.source_type === 'managebac_ics' ||
                (old.source != null && old.source !== 'manual') || (old.source_type != null && old.source_type !== 'manual')) {
                throw new ServiceError('source_task_readonly');
            }
            if (command.kind === 'delete') {
                doc.tombstones[entityKey] = { table: 'tasks', id: taskId, deleted_at: now,
                    last_synced_hash: previous.hash, source_device_id: 'cloud-mcp-prototype' };
                delete doc.entities[entityKey];
            }
            record = command.kind === 'update' ? updatedRecord(old, command.input.patch, now) : old;
        }
        if (command.kind !== 'delete') {
            const hash = this.hashRecord(record);
            doc.entities[entityKey] = { key: entityKey, table: 'tasks', id: taskId, record, hash,
                dirty: false, updated_at: now, last_synced_hash: hash, source_device_id: 'cloud-mcp-prototype' };
        }
        doc.cloud_updated_at = now;
        doc.manifest = { ...doc.manifest, entity_count: Object.keys(doc.entities).length,
            tombstone_count: Object.keys(doc.tombstones).length, updated_at: now };
        const current = await this.authorized(caller, id);
        if (current.generation !== space.generation) throw new ServiceError('connection_changed');
        return this.snapshots.commit(id, version, doc, receiptKey, fingerprint, taskId);
    }
}

export function registerPrototypeWrites(server: McpServer, writes: PrototypeTaskWrites, caller: Caller) {
    server.registerTool('timewhere_task_create', { inputSchema: createInput, annotations: { readOnlyHint: false, destructiveHint: false } },
        input => toolResult(() => writes.execute(caller, { kind: 'create', input })));
    server.registerTool('timewhere_task_update', { inputSchema: updateInput, annotations: { readOnlyHint: false, destructiveHint: true } },
        input => toolResult(() => writes.execute(caller, { kind: 'update', input })));
    server.registerTool('timewhere_task_delete', { inputSchema: deleteInput, annotations: { readOnlyHint: false, destructiveHint: true } },
        input => toolResult(() => writes.execute(caller, { kind: 'delete', input })));
}
