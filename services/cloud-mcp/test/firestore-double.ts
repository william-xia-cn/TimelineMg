import assert from 'node:assert/strict';
import { FieldValue, type Firestore } from '@google-cloud/firestore';

// Transactional fake, retained across simulated service instances. No production credentials or network.
export function firestoreDouble() {
    type Ref = { key: string; collection(name: string): Collection };
    type Collection = { doc(id: string): Ref; where(field: string, op: string, end: Date): unknown };
    const docs = new Map<string, Record<string, unknown>>();
    const hooks = { beforeCommit: (_next: typeof docs) => {}, afterCommit: (_next: typeof docs) => {} };
    const collection = (prefix: string): Collection => ({
        where(field, op, end) {
            assert.equal(op, '<=');
            return { orderBy: (order: string) => {
                assert.equal(order, field);
                return { limit: (limit: number) => ({ get: async () => ({
                    docs: [...docs.entries()].filter(([key, doc]) => key.startsWith(prefix + '/') &&
                        doc[field] instanceof Date && doc[field] <= end)
                        .sort((a, b) => Number(a[1][field]) - Number(b[1][field])).slice(0, limit)
                        .map(([key, doc]) => ({ id: key.split('/').at(-1), get: (name: string) => doc[name] }))
                }) }) };
            } };
        },
        doc: id => ({
        key: prefix + '/' + id, collection: name => collection(prefix + '/' + id + '/' + name)
    }) });
    let queue = Promise.resolve();
    const db = { collection, runTransaction<T>(action: (tx: object) => Promise<T>) {
        const run = queue.then(async () => {
            const next = new Map(docs);
            const get = (ref: Ref) => ({ exists: next.has(ref.key), get: (field: string) => next.get(ref.key)?.[field] });
            const result = await action({
                get, getAll: (...refs: Ref[]) => refs.map(get),
                create(ref: Ref, fields: Record<string, unknown>) {
                    assert.ok(!next.has(ref.key)); next.set(ref.key, fields);
                },
                update(ref: Ref, fields: Record<string, unknown>) {
                    assert.ok(next.has(ref.key));
                    const value = { ...next.get(ref.key), ...fields };
                    for (const [k, v] of Object.entries(fields)) if (v === FieldValue.delete()) delete value[k];
                    next.set(ref.key, value);
                },
                set(ref: Ref, fields: Record<string, unknown>) { next.set(ref.key, fields); },
                delete(ref: Ref) { next.delete(ref.key); }
            });
            hooks.beforeCommit(next);
            docs.clear();
            for (const [key, value] of next) docs.set(key, value);
            hooks.afterCommit(next);
            return result;
        });
        queue = run.then(() => {}, () => {});
        return run;
    } } as unknown as Firestore;
    return { db, docs, hooks };
}
