import { z } from 'zod';
import { snapshotDigest } from './tasks.js';
import { ServiceError } from './types.js';

type Values = Record<string, unknown>;
const values = z.record(z.string(), z.unknown());
const common = { taskId: z.string(), baseRecordHash: z.string() };
export const recoverySchema = z.discriminatedUnion('kind', [
    z.object({ ...common, kind: z.literal('create'), record: values }),
    z.object({ ...common, kind: z.literal('delete'), tomb: values }),
    z.object({ ...common, kind: z.literal('update'), patch: values,
        beforeFields: z.record(z.string(), z.string()).optional(), identity: z.string().optional() })
]);
export type Recovery = z.infer<typeof recoverySchema>;

export function stableJson(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
    if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, item]) => JSON.stringify(key) + ':' + stableJson(item)).join(',') + '}';
    return JSON.stringify(value);
}

// Compare raw v1 values (including absent vs null), not the MCP display projection.
export const digest = (value: unknown) => snapshotDigest(stableJson(value));
const fieldDigest = (row: Values, field: string) => digest(Object.hasOwn(row, field) ? [row[field]] : []);
const identity = (row: Values) =>
    digest([row.id, row.created_at ?? null, row.source ?? null, row.source_type ?? null, row.readonly ?? null]);

export function updateEvidence(taskId: string, record: Values, patch: Values) {
    const beforeFields = Object.fromEntries(Object.keys(patch).filter(k => k !== 'updated_at')
        .map(field => [field, fieldDigest(record, field)]));
    return { kind: 'update' as const, taskId, patch, identity: identity(record), beforeFields };
}

export function watchedFields(op: Recovery) {
    if (op.kind === 'create') return ['presence'];
    if (op.kind === 'delete') return ['deletion'];
    return Object.keys(op.patch).filter(field => field !== 'updated_at');
}

export type Target = { record?: Values; tomb?: unknown };
export function inspect(op: Recovery, { record, tomb }: Target, fields = watchedFields(op)) {
    if (fields.length === 0) return 'superseded';
    if (record && tomb !== undefined) return 'inconsistent';
    if (op.kind === 'delete') {
        if (record) return 'reappeared';
        if (tomb === undefined) return 'marker_missing';
        return digest(tomb) === digest(op.tomb) ? 'intact' : 'marker_changed';
    }
    if (tomb !== undefined) {
        const marker = values.safeParse(tomb);
        return marker.success && marker.data.table === 'tasks' && String(marker.data.id) === op.taskId &&
            typeof marker.data.deleted_at === 'string' && Number.isFinite(Date.parse(marker.data.deleted_at))
            ? 'deleted' : 'inconsistent';
    }
    if (!record) return 'missing';
    const expectedIdentity = op.kind === 'create' ? identity(op.record) : op.identity;
    if (expectedIdentity && identity(record) !== expectedIdentity) return 'identity_changed';
    if (op.kind === 'create') return 'intact';
    let reverted = false, changed = false;
    for (const field of fields) {
        if (!Object.hasOwn(op.patch, field)) throw new ServiceError('invalid_write_evidence');
        const actual = fieldDigest(record, field);
        if (actual === fieldDigest(op.patch, field)) continue;
        if (actual === op.beforeFields?.[field]) reverted = true;
        else changed = true;
    }
    if (reverted) return changed ? 'mixed' : 'reverted';
    return changed ? 'changed' : 'intact';
}

export type Observation = ReturnType<typeof inspect>;
export const watchDelays = [30_000, 180_000, 600_000, 3_600_000];
export const watchLifetime = (deletion: boolean) => (deletion ? 7 : 1) * 86_400_000;

export type Watch = {
    scope: string;
    target: string;
    fields: string[];
    uploadRevision?: string;
    confirmation: 'snapshot' | 'target';
};
