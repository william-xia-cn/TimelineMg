import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Google } from './google.js';
import { permissions, requireSpace, ServiceError, spaceIdSchemaPattern, type Caller, type CredentialVault, type Space, type Store } from './types.js';

const spaceId = z.string().regex(spaceIdSchemaPattern);
const itemId = z.string().min(1).max(160);
const date = z.iso.date();
const timestamp = z.iso.datetime({ offset: true });
const progress = z.enum(['not_started', 'in_progress', 'completed']);
const priorities = z.enum(['urgent', 'important', 'medium', 'low', 'P1', 'P2', 'P3', 'P4']);
const source = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const spaceShape = { space_id: spaceId };
export const spaceInput = z.strictObject(spaceShape);
export const detailInput = z.strictObject({ ...spaceShape, task_id: itemId });
export const listInput = z.strictObject({
    ...spaceShape,
    progress: progress.optional(),
    date_from: date.optional(),
    date_to: date.optional(),
    plan_id: z.union([itemId, z.number().int().safe()]).optional(),
    source: source.optional(),
    limit: z.number().int().min(1).max(200).default(20),
    cursor: z.string().max(1024).optional()
}).refine(input => !input.date_from || !input.date_to || input.date_from <= input.date_to);

const dictionary = z.record(z.string(), z.unknown());
const entity = z.object({ id: itemId, table: z.string(), record: dictionary });
const documentV1 = z.object({
    schema: z.literal('timewhere-sync-v1'),
    version: z.literal(1),
    cloud_updated_at: z.unknown().optional(),
    entities: dictionary,
    tombstones: dictionary
});
const checklistItem = z.object({
    id: z.union([itemId, z.number().int().safe()]),
    title: z.string(),
    checked: z.boolean().optional()
});

function decodeDocument(body: Buffer) {
    let data: unknown;
    try {
        data = JSON.parse(body.toString('utf8'));
    } catch {
        throw new ServiceError('invalid_sync_document');
    }
    const parsed = documentV1.safeParse(data);
    if (!parsed.success) throw new ServiceError('unsupported_sync_schema');
    return parsed.data;
}

type EntityId = string | number | null;

function readId(value: unknown): EntityId {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    return typeof value === 'string' && value.length > 0 && value.length <= 160 ? value : null;
}

function text(value: unknown, length: number): string {
    return typeof value === 'string' ? value.slice(0, length) : '';
}

function validTimestamp(value: unknown): string | null {
    return timestamp.safeParse(value).data ?? null;
}

function taskRows(doc: ReturnType<typeof decodeDocument>) {
    const rows = new Map<string, Record<string, unknown>>();
    for (const [key, value] of Object.entries(doc.entities)) {
        if (!key.startsWith('tasks:') || Object.hasOwn(doc.tombstones, key)) continue;
        const parsed = entity.safeParse(value);
        const row = parsed.data;
        if (!row || row.table !== 'tasks' || key !== `tasks:${row.id}` || String(readId(row.record.id)) !== row.id) {
            throw new ServiceError('invalid_sync_document');
        }
        rows.set(row.id, row.record);
    }
    return rows;
}

function summarize(id: string, row: Record<string, unknown>, notes: boolean) {
    const candidate = row.progress ?? row.status;
    return {
        id,
        title: text(row.title, 200),
        plan_id: readId(row.plan_id),
        bucket_id: readId(row.bucket_id),
        start_date: date.safeParse(row.start_date).data ?? null,
        due_date: date.safeParse(row.due_date ?? row.deadline).data ?? null,
        progress: progress.safeParse(candidate).data ?? 'not_started',
        priority: priorities.safeParse(row.priority).data ?? null,
        source: source.safeParse(row.source ?? row.source_type).data ?? 'manual',
        readonly: row.readonly === true,
        ...(notes ? { notes: text(row.notes ?? row.description, 5000) } : {})
    };
}

function detail(id: string, row: Record<string, unknown>, notes: boolean) {
    const checklist = Array.isArray(row.checklist) ? row.checklist.slice(0, 100) : [];
    return {
        ...summarize(id, row, notes),
        arranged_date: date.safeParse(row.arranged_date).data ?? null,
        schedule_time: z.string().regex(/^\d{2}:\d{2}$/).safeParse(row.schedule_time).data ?? null,
        duration: typeof row.duration === 'number' && Number.isFinite(row.duration) ? row.duration : null,
        checklist: checklist.flatMap(item => {
            const { data } = checklistItem.safeParse(item);
            return data ? [{ ...data, title: data.title.slice(0, 200) }] : [];
        }),
        labels: (Array.isArray(row.labels) ? row.labels.slice(0, 50) : []).map(readId).filter(id => id !== null),
        completed_at: validTimestamp(row.completed_at),
        created_at: validTimestamp(row.created_at),
        updated_at: validTimestamp(row.updated_at),
        ...(notes ? { description: text(row.description ?? row.notes, 5000) } : {})
    };
}

const cursorSchema = z.object({
    context: z.string(),
    document: z.string(),
    offset: z.number().int().positive().safe()
});
export const snapshotDigest = (value: string | Buffer) => createHash('sha256').update(value).digest('base64url');
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export class Queries {
    constructor(private readonly store: Store,
        private readonly google: Pick<Google, 'refresh' | 'findSyncFile' | 'downloadSyncFile'>, private readonly vault: CredentialVault,
        private readonly cursorKey: Uint8Array) {}

    private mac(body: string) {
        return createHmac('sha256', this.cursorKey).update(body).digest();
    }

    private encodeCursor(value: z.infer<typeof cursorSchema>) {
        const body = Buffer.from(JSON.stringify(value)).toString('base64url');
        return `${body}.${this.mac(body).toString('base64url')}`;
    }

    private cursorOffset(value: string, context: string, document: string) {
        const [body, signature, extra] = value.split('.');
        if (!body || !signature || extra !== undefined) throw new ServiceError('invalid_cursor');
        const received = Buffer.from(signature, 'base64url');
        const expected = this.mac(body);
        if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
            throw new ServiceError('invalid_cursor');
        }
        let cursor: z.infer<typeof cursorSchema>;
        try {
            cursor = cursorSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
        } catch {
            throw new ServiceError('invalid_cursor');
        }
        if (cursor.context !== context) throw new ServiceError('invalid_cursor');
        if (cursor.document !== document) throw new ServiceError('stale_cursor');
        return cursor.offset;
    }

    private publicSpace(space: Space, caller: Caller, writableSpace?: string) {
        return {
            space_id: space.id, alias: space.alias, timezone: space.timezone,
            permissions: permissions(space, caller), connected: Boolean(space.binding),
            task_access: space.id === writableSpace ? 'read_write' : 'read'
        };
    }

    async spaces(caller: Caller, writableSpace?: string) {
        return {
            status: 'ok',
            spaces: (await this.store.listOwnedSpaces(caller.subject))
                .filter(space => permissions(space, caller).includes('tasks.read'))
                .map(space => this.publicSpace(space, caller, writableSpace))
        };
    }

    private async snapshot(caller: Caller, id: string) {
        const space = requireSpace(await this.store.getSpace(id), caller, 'tasks.read');
        if (!space.binding) throw new ServiceError('reauthorization_required');
        const access = await this.google.refresh(await this.vault.decrypt(space.id, space.binding.encryptedRefreshToken));
        const file = await this.google.findSyncFile(access);
        if (file.id !== space.binding.fileId) throw new ServiceError('sync_document_binding_changed');
        const bytes = await this.google.downloadSyncFile(file.id, access);
        const doc = decodeDocument(bytes);
        const current = requireSpace(await this.store.getSpace(id), caller, 'tasks.read');
        if (!current.binding || current.generation !== space.generation) throw new ServiceError('connection_changed');
        return {
            space: current,
            doc,
            document: snapshotDigest(bytes),
            metadata: {
                status: 'ok', space_id: id, data_source: 'google_drive',
                cloud_updated_at: validTimestamp(doc.cloud_updated_at),
                file_modified_at: validTimestamp(file.modifiedTime),
                device_sync_status: 'unknown',
                read_at: new Date().toISOString()
            }
        };
    }

    async status(caller: Caller, id: string, writableSpace?: string) {
        const snapshot = await this.snapshot(caller, id);
        return { ...snapshot.metadata, ...this.publicSpace(snapshot.space, caller, writableSpace) };
    }

    async list(caller: Caller, input: z.infer<typeof listInput>) {
        const { space, doc, document, metadata } = await this.snapshot(caller, input.space_id);
        const notes = permissions(space, caller).includes('tasks.notes.read');
        const context = snapshotDigest(JSON.stringify([
            caller.subject, caller.clientId, space.id, space.generation, notes, input.progress,
            input.date_from, input.date_to, input.plan_id, input.source, input.limit
        ]));
        const offset = input.cursor ? this.cursorOffset(input.cursor, context, document) : 0;
        const matches = Array.from(taskRows(doc), ([id, row]) => summarize(id, row, notes))
            .filter(task => (!input.progress || task.progress === input.progress) &&
                (input.plan_id === undefined || String(input.plan_id) === String(task.plan_id)) &&
                (!input.source || task.source === input.source) &&
                (!input.date_from || (task.due_date !== null && task.due_date >= input.date_from)) &&
                (!input.date_to || (task.due_date !== null && task.due_date <= input.date_to)))
            .sort((a, b) => cmp(a.due_date ?? '9999-99-99', b.due_date ?? '9999-99-99') ||
                cmp(a.title, b.title) || cmp(a.id, b.id));
        const tasks = matches.slice(offset, offset + input.limit);
        const next = offset + tasks.length;
        return { ...metadata, count: tasks.length, tasks,
            next_cursor: next < matches.length ? this.encodeCursor({ context, document, offset: next }) : null };
    }

    async get(caller: Caller, input: z.infer<typeof detailInput>, includeSnapshotVersion = false) {
        const { metadata, doc, space, document } = await this.snapshot(caller, input.space_id);
        const row = taskRows(doc).get(input.task_id);
        if (!row) throw new ServiceError('task_not_found');
        return { ...metadata, ...(includeSnapshotVersion ? { snapshot_version: document } : {}),
            task: detail(input.task_id, row, permissions(space, caller).includes('tasks.notes.read')) };
    }
}
