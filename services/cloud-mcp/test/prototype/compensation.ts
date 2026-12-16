import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { snapshotDigest } from '../../src/tasks.js';
import type { SyncEntity, SyntheticSnapshot } from './task-crud.js';

const sync = createRequire(import.meta.url)('../../../../../extension/shared/js/google-sync.js');
const digest = (value: unknown) => snapshotDigest(sync.stableJson(value));
type RecordData = SyncEntity['record'];
type Change =
    | { kind: 'create'; entity: SyncEntity }
    | { kind: 'update'; patch: RecordData }
    | { kind: 'delete'; tombstone: SyntheticSnapshot['tombstones'][string] };
type Entry = { base: string; expected: string; change: Change; operation: string; review?: string; blocked?: boolean };

// Only the task state matters: device stamps and unrelated records can legitimately change.
function state(doc: SyntheticSnapshot, key: string) {
    return digest([doc.entities[key]?.record ?? null, Boolean(doc.tombstones[key])]);
}

// In-memory side journal, one instance per authorized binding. No Drive write adapter.
export class Compensation {
    private readonly latest = new Map<string, Entry>();

    constructor(private readonly binding: string) {}

    observeDeletes(binding: string, keys: string[]) {
        if (binding !== this.binding) throw new Error('connection_changed');
        for (const key of keys) {
            const entry = this.latest.get(key);
            if (entry) {
                entry.blocked = true;
                entry.review = undefined;
            }
        }
    }

    // Called in commit order for verified, non-replayed MCP writes only.
    record(id: string, operation: string, before: SyntheticSnapshot, after: SyntheticSnapshot) {
        const key = `tasks:${id}`;
        const old = before.entities[key];
        const next = after.entities[key];
        let change: Change;
        if (before.tombstones[key] || Boolean(next) === Boolean(after.tombstones[key])) {
            throw new Error('invalid_transition');
        }
        if (!next) {
            if (!old) throw new Error('invalid_transition');
            change = { kind: 'delete', tombstone: after.tombstones[key] };
        } else if (!old) {
            change = { kind: 'create', entity: next };
        } else {
            const patch = Object.fromEntries(Object.entries(next.record)
                .filter(([field, value]) => !isDeepStrictEqual(value, old.record[field])));
            if (!isDeepStrictEqual({ ...old.record, ...patch }, next.record)) throw new Error('unsupported_patch');
            change = { kind: 'update', patch };
        }
        this.latest.set(key, { operation, base: state(before, key), expected: state(after, key),
            change: structuredClone(change) });
    }

    inspect(binding: string, id: string, doc: SyntheticSnapshot) {
        if (binding !== this.binding) throw new Error('connection_changed');
        const key = `tasks:${id}`;
        const entry = this.latest.get(key);
        if (!entry) throw new Error('untracked');
        const review = digest([binding, key, entry.operation, entry.expected, doc]);
        if (!entry.review?.startsWith(review + '.')) entry.review = undefined;
        // Once observed, contrary evidence must survive a later stale snapshot.
        const block = (status: 'review' | 'later_delete') => {
            entry.blocked = true;
            entry.review = undefined;
            return { status } as const;
        };
        if (entry.blocked || doc.manifest.force || (doc.entities[key] && doc.tombstones[key])) return block('review');
        const actual = state(doc, key);
        if (actual === entry.expected) return { status: 'intact' } as const;
        if (doc.tombstones[key]) return block('later_delete');
        if (actual !== entry.base) return block('review');
        const record = entry.change.kind === 'create' ? entry.change.entity.record : doc.entities[key].record;
        const plan = `plans:${record.plan_id}`;
        if (record.plan_id == null || doc.tombstones[plan] ||
            doc.entities[plan]?.record.id !== record.plan_id) return block('review');
        // A return to the pre-image is evidence of divergence, NOT evidence of intent.
        entry.review ??= review + '.' + randomUUID();
        return { status: 'possible_rollback', ticket: entry.review } as const;
    }

    // A proposed repair, not a commit. Confirmation applies only to this exact observation.
    propose(binding: string, id: string, doc: SyntheticSnapshot, ticket: string, confirmed: boolean, now: string) {
        if (!confirmed) throw new Error('confirmation_required');
        const check = this.inspect(binding, id, doc);
        if (check.status !== 'possible_rollback' || check.ticket !== ticket) throw new Error('stale_review');
        const key = `tasks:${id}`;
        const entry = this.latest.get(key)!;
        entry.review = undefined;
        const next = structuredClone(doc);
        const change = entry.change;
        if (change.kind === 'delete') {
            delete next.entities[key];
            next.tombstones[key] = { ...change.tombstone, deleted_at: now };
        } else if (change.kind === 'create') {
            next.entities[key] = structuredClone(change.entity);
        } else {
            const entity = next.entities[key];
            Object.assign(entity.record, structuredClone(change.patch));
            entity.hash = entity.last_synced_hash = sync.hashValue(entity.record);
            entity.updated_at = now;
            entity.dirty = false;
            entity.source_device_id = 'cloud-mcp-prototype';
        }
        if (state(next, key) !== entry.expected) throw new Error('repair_mismatch');
        next.cloud_updated_at = now;
        next.manifest = { ...next.manifest, updated_at: now, entity_count: Object.keys(next.entities).length,
            tombstone_count: Object.keys(next.tombstones).length };
        return next;
    }
}
