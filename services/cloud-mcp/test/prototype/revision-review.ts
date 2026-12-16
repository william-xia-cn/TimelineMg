import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import type { SyntheticSnapshot } from './task-crud.js';

const sync = createRequire(import.meta.url)('../../../../../extension/shared/js/google-sync.js');
type Revision = { id: string; binding: string; md5Checksum?: string; keepForever: boolean };
type Anchor = Revision & { bytes: Buffer };
type Window = {
    base: Anchor;
    head: Anchor;
    pages: { revisions: Revision[]; nextPageToken?: string }[];
    readPinned: (id: string) => Buffer | undefined;
};

// Synthetic bytes only. MD5 models Drive's transport checksum, not authorization.
export const checksum = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');

function decode(bytes: Buffer) {
    try {
        const doc: SyntheticSnapshot = JSON.parse(bytes.toString('utf8'));
        sync.validateSyncDocument(doc);
        if (doc.version !== 1 || !doc.manifest || doc.manifest.force) return;
        for (const [key, row] of Object.entries(doc.entities)) {
            if (!key.startsWith('tasks:')) continue;
            if (doc.tombstones[key] || row.key !== key || row.table !== 'tasks' || key !== 'tasks:' + row.id ||
                String(row.record.id) !== row.id || row.hash !== sync.hashValue(row.record)) return;
        }
        return doc;
    } catch {
        return;
    }
}

// Review one known write interval. IDs are opaque; the caller supplies observed order.
// Even a fully paged list cannot establish that Drive retained every intermediate write.
export function reviewWindow({ base, head, pages, readPinned }: Window) {
    const revisions = pages.flatMap(page => page.revisions);
    if (base.binding !== head.binding || revisions.some(r => r.binding !== base.binding)) {
        throw new Error('connection_changed');
    }
    if (!pages.length || pages.some((page, index) => Boolean(page.nextPageToken) !== (index < pages.length - 1)) ||
        revisions.length < 2 || revisions[0].id !== base.id || revisions.at(-1)?.id !== head.id ||
        new Set(revisions.map(r => r.id)).size !== revisions.length) return { status: 'window_incomplete' } as const;
    for (const [anchor, row] of [[base, revisions[0]], [head, revisions.at(-1)!]] as const) {
        if (!row.md5Checksum || row.md5Checksum !== checksum(anchor.bytes)) {
            return { status: 'anchor_mismatch' } as const;
        }
    }
    const beforeDoc = decode(base.bytes);
    const currentDoc = decode(head.bytes);
    if (!beforeDoc || !currentDoc) return { status: 'review' } as const;
    if (revisions.length === 2) return { status: 'no_intermediate_observed' } as const;
    const history: SyntheticSnapshot[] = [];
    for (const revision of revisions.slice(1, -1)) {
        if (!revision.keepForever) return { status: 'metadata_only' } as const;
        const bytes = readPinned(revision.id);
        if (!bytes || checksum(bytes) !== revision.md5Checksum) return { status: 'unreadable' } as const;
        const doc = decode(bytes);
        if (!doc) return { status: 'review' } as const;
        history.push(doc);
    }
    const keys = new Set(history.flatMap(doc => [...Object.keys(doc.entities), ...Object.keys(doc.tombstones)]));
    for (const key of Object.keys(beforeDoc.entities)) keys.add(key);
    const lostDeletes = [...keys].filter(key => key.startsWith('tasks:') && !currentDoc.tombstones[key] &&
        history.some(doc => doc.tombstones[key]));
    if (lostDeletes.length) return { status: 'lost_delete', binding: head.binding, keys: lostDeletes } as const;
    const candidates: string[] = [];
    for (const key of keys) {
        if (!key.startsWith('tasks:')) continue;
        const before = beforeDoc.entities[key]?.record;
        const current = currentDoc.entities[key]?.record;
        const observations = history.map(doc => doc.entities[key]?.record);
        const changes = observations.filter(record => !isDeepStrictEqual(record, before));
        if (!changes.length || changes.every(record => isDeepStrictEqual(record, current))) continue;
        const record = changes[0];
        if (!record || !isDeepStrictEqual(current, before) || beforeDoc.tombstones[key] || currentDoc.tombstones[key] ||
            !changes.every(value => isDeepStrictEqual(value, record)) ||
            observations.slice(observations.indexOf(record)).some(value => !isDeepStrictEqual(value, record)) ||
            record.readonly || record.source_type || (record.source != null && record.source !== 'manual') ||
            record.recurrence_series_id || record.bucket_id != null || (record.labels as unknown[] | undefined)?.length ||
            typeof record.id !== 'string' || key !== `tasks:${record.id}` || record.plan_id == null ||
            currentDoc.tombstones[`plans:${record.plan_id}`] ||
            currentDoc.entities[`plans:${record.plan_id}`]?.record.id !== record.plan_id) {
            return { status: 'review' } as const;
        }
        candidates.push(key);
    }
    if (candidates.length !== 1) return { status: 'review' } as const;
    const key = candidates[0];
    const historical = history.at(-1)!.entities[key];
    // Local preview only, never return the historical file or apply a blind PATCH.
    return { status: 'candidate', key, headId: head.id, entity: historical } as const;
}
