import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerReadTools } from '../src/server.js';
import { Queries } from '../src/tasks.js';
import { Compensation } from './prototype/compensation.js';
import { checksum, reviewWindow } from './prototype/revision-review.js';
import type { Caller, Space, Store } from '../src/types.js';
import { PrototypeTaskWrites, registerPrototypeWrites, SyntheticSnapshots, type SyncEntity, type SyntheticSnapshot } from './prototype/task-crud.js';

const sync = createRequire(import.meta.url)('../../../../extension/shared/js/google-sync.js');
const before = '2026-01-01T08:00:00.000Z';
const after = '2026-01-01T09:00:00.000Z';
const writer: Caller = { subject: 'owner-a', clientId: 'agent', scopes: ['tasks.read', 'tasks.write'] };
const reader: Caller = { ...writer, scopes: ['tasks.read'] };
const names = { create: 'timewhere_task_create', get: 'timewhere_task_get', list: 'timewhere_tasks_list',
    update: 'timewhere_task_update', delete: 'timewhere_task_delete' };
const baseTask = { id: 'seed', plan_id: 1, title: 'Seed', progress: 'not_started', deadline: '2026-02-01', notes: 'private-fixture' };

function entity(table: string, record: Record<string, unknown>, dirty = false, baseHash?: string): SyncEntity {
    const id = String(record.id);
    const hash: string = sync.hashValue(record);
    return { key: `${table}:${id}`, table, id, record, hash, last_synced_hash: baseHash ?? hash,
        dirty, updated_at: before, source_device_id: 'fake-client' };
}

function fixture(): SyntheticSnapshot {
    const records = [entity('plans', { id: 1, name: 'Synthetic plan' }), entity('tasks', baseTask),
        entity('tasks', { id: 'imported', title: 'Imported', source_type: 'managebac_ics' }),
        entity('settings', { id: 'sync-marker', value: 'private-fixture' })];
    return { schema: 'timewhere-sync-v1', version: 1, cloud_updated_at: before,
        entities: Object.fromEntries(records.map(item => [item.key, item])), tombstones: {},
        manifest: { entity_count: records.length, tombstone_count: 0 } };
}

function setup(t: TestContext) {
    const snapshots = new SyntheticSnapshots({ a: fixture(), b: fixture() });
    const space = (id: string): Space => ({ id, alias: id, ownerSubject: `owner-${id}`, timezone: 'UTC', generation: 1,
        grants: [{ clientId: 'agent', scopes: ['tasks.read', 'tasks.write'] }],
        binding: { googleSubject: 'mock', encryptedRefreshToken: id, fileId: id } });
    const spaces = new Map([['a', space('a')], ['b', space('b')]]);
    const prohibited = async (): Promise<never> => { throw new Error('not used by the prototype'); };
    const store: Store = { getSpace: async id => spaces.get(id) ?? null,
        listOwnedSpaces: async subject => [...spaces.values()].filter(row => row.ownerSubject === subject),
        saveAttempt: prohibited, consumeAttempt: prohibited, connect: prohibited, disconnect: prohibited };
    const mockDrive = { refresh: async (id: string) => id,
        findSyncFile: async (id: string) => ({ id, name: 'timewhere-sync-v1.json' }),
        downloadSyncFile: async (id: string, access: string) => { assert.equal(id, access); return snapshots.bytes(id); } };
    const queries = new Queries(store, mockDrive, { encrypt: prohibited, decrypt: async (id, ciphertext) => {
        assert.equal(id, ciphertext);
        return id;
    } }, Buffer.alloc(32, 42));
    const writes = new PrototypeTaskWrites(store, snapshots, sync.hashValue, () => after);
    async function connect(caller = writer) {
        const server = new McpServer({ name: 'synthetic-cloud-crud', version: '0.1.0' });
        const writableSpace = caller.scopes.includes('tasks.write')
            ? [...spaces.values()].find(space => space.ownerSubject === caller.subject && space.grants.some(grant =>
                grant.clientId === caller.clientId && grant.scopes.includes('tasks.write')))?.id : undefined;
        registerReadTools(server, queries, caller, writableSpace);
        registerPrototypeWrites(server, writes, caller);
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'synthetic-acceptance', version: '0.1.0' });
        t.after(async () => { await client.close(); await server.close(); });
        await server.connect(serverTransport);
        await client.connect(clientTransport);
        return (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    }
    return { connect, snapshots, spaces };
}

type Run = Awaited<ReturnType<ReturnType<typeof setup>['connect']>>;
type Result = Awaited<ReturnType<Run>>;
function ok(reply: Result) {
    assert.notEqual(reply.isError, true);
    assert.ok(reply.structuredContent);
    return reply.structuredContent as Record<string, any>;
}
function denied(reply: Result, reason?: string) {
    assert.equal(reply.isError, true);
    if (reason) assert.deepEqual(reply.structuredContent, { status: 'error', reason });
}
const task = (taskId: string) => ({ space_id: 'a', task_id: taskId });
const createArgs = { space_id: 'a', title: 'Created', plan_id: 1, due_date: '2026-02-01', idempotency_key: 'create-1' };

test('synthetic MCP CRUD is idempotent and reads the same snapshot without exposing private fields', async t => {
    const { connect, snapshots } = setup(t);
    const run = await connect();
    const baseline = (await snapshots.read('a')).doc;
    const [left, right] = await Promise.all([run(names.create, createArgs), run(names.create, createArgs)]);
    const created = ok(left);
    assert.equal(created.task_id, ok(right).task_id);
    assert.deepEqual([created.replayed, ok(right).replayed].sort(), [false, true]);
    assert.equal(created.cloud_updated_at, after);
    const target = task(created.task_id);
    const listed = ok(await run(names.list, { space_id: 'a' }));
    assert.equal(listed.tasks.filter((row: { id: string }) => row.id === created.task_id).length, 1);
    assert.equal(listed.cloud_updated_at, after);
    assert.doesNotMatch(JSON.stringify(listed), /private-fixture/);
    denied(await run(names.create, { ...createArgs, title: 'Different' }), 'idempotency_conflict');
    denied(await run(names.create, { ...createArgs, idempotency_key: 'bad-plan', plan_id: 2 }), 'plan_not_found');
    const detail = ok(await run(names.get, target));
    assert.equal(detail.snapshot_version, created.snapshot_version);
    assert.equal(detail.task.source, 'manual');
    const update = { ...target, idempotency_key: 'update-1', expected_snapshot_version: detail.snapshot_version,
        patch: { title: 'Updated', progress: 'completed' } };
    const changed = ok(await run(names.update, update));
    assert.equal(ok(await run(names.update, update)).replayed, true);
    const completed = ok(await run(names.get, target));
    assert.equal(completed.task.title, 'Updated');
    assert.equal(completed.task.due_date, createArgs.due_date);
    assert.equal(completed.task.completed_at, after);
    const drop = { ...target, idempotency_key: 'delete-1', expected_snapshot_version: changed.snapshot_version };
    denied(await run(names.delete, { ...drop, user_confirmed: false }));
    const deleted = ok(await run(names.delete, { ...drop, user_confirmed: true }));
    assert.equal(ok(await run(names.delete, { ...drop, user_confirmed: true })).replayed, true);
    assert.equal(ok(await run(names.create, createArgs)).task_id, created.task_id);
    denied(await run(names.get, target), 'task_not_found');
    denied(await run(names.update, { ...update, idempotency_key: 'stale', patch: { title: 'Stale' } }), 'snapshot_conflict');
    denied(await run(names.update, { ...update, idempotency_key: 'current', expected_snapshot_version: deleted.snapshot_version }), 'task_deleted');
    const current = (await snapshots.read('a')).doc;
    const key = `tasks:${created.task_id}`;
    assert.ok(current.tombstones[key]);
    assert.equal(current.entities[key], undefined);
    assert.deepEqual(current.entities, baseline.entities);
    assert.deepEqual((await snapshots.read('b')).doc, fixture());
});

test('same-version concurrent updates cannot silently overwrite and writes require a separate grant', async t => {
    const { connect, snapshots, spaces } = setup(t);
    const a = await connect();
    const b = await connect();
    const readOnly = await connect(reader);
    const seed = task('seed');
    const version = ok(await a(names.get, seed)).snapshot_version;
    const change = (title: string) => ({ ...seed, expected_snapshot_version: version, idempotency_key: title, patch: { title } });
    denied(await readOnly(names.update, change('blocked')), 'access_denied');
    denied(await a(names.create, { ...createArgs, space_id: 'b' }), 'access_denied');
    denied(await a(names.update, { ...change('protected'), task_id: 'imported' }), 'source_task_readonly');
    denied(await a(names.delete, { ...seed, task_id: 'imported', idempotency_key: 'drop-import',
        expected_snapshot_version: version, user_confirmed: true }), 'source_task_readonly');
    denied(await a(names.update, { ...change('bad-field'), patch: { source: 'manual' } }));
    const mutation = { ...change('no-key'), idempotency_key: undefined };
    denied(await a(names.update, mutation));
    const read = snapshots.read.bind(snapshots);
    let readers = 0;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const rendezvous = t.mock.method(snapshots, 'read', async (id: string) => {
        const base = await read(id);
        if (++readers === 2) open();
        await gate;
        assert.equal(base.version, version);
        return base;
    });
    const responses = await Promise.all([a(names.update, change('First')), b(names.update, change('Second'))]);
    rendezvous.mock.restore();
    assert.equal(readers, 2);
    assert.equal(responses.filter(response => response.isError).length, 1);
    const winner = responses[0].isError ? 'Second' : 'First';
    const loser = winner === 'First' ? 'Second' : 'First';
    denied(responses[winner === 'First' ? 1 : 0], 'snapshot_conflict');
    const current = ok(await a(names.get, seed));
    assert.equal(current.task.title, winner);
    assert.equal((await snapshots.read('a')).doc.entities['tasks:seed'].record.notes, baseTask.notes);
    ok(await b(names.update, { ...change(loser), expected_snapshot_version: current.snapshot_version }));
    spaces.get('a')!.grants[0].scopes = ['tasks.read'];
    denied(await a(names.update, change(winner)), 'access_denied');
});

test('existing client merge honors the synthetic tombstone and surfaces a dirty edit as conflict', async t => {
    const { connect, snapshots } = setup(t);
    const run = await connect();
    const initial = await snapshots.read('a');
    ok(await run(names.delete, { ...task('seed'), idempotency_key: 'delete', user_confirmed: true,
        expected_snapshot_version: initial.version }));
    const { doc } = await snapshots.read('a');
    assert.equal(sync.validateSyncDocument(doc), true);
    const tomb = doc.tombstones['tasks:seed'];
    assert.equal(tomb.last_synced_hash, initial.doc.entities['tasks:seed'].hash);
    const clean = sync.planSyncMerge(initial.doc, doc);
    assert.ok(clean.apply_local.some((item: { key: string; action: string }) =>
        item.key === 'tasks:seed' && item.action === 'delete_local'));
    assert.ok(!clean.upload_keys.includes('tasks:seed'));
    const dirty = structuredClone(initial.doc);
    dirty.entities['tasks:seed'] = entity('tasks', { ...baseTask, title: 'Unsynced edit' }, true, tomb.last_synced_hash);
    const conflict = sync.planSyncMerge(dirty, doc);
    assert.equal(conflict.conflicts[0].conflict_type, 'local_update_vs_remote_delete');
    assert.ok(!conflict.upload_keys.includes('tasks:seed'));
});

async function legacyRace(t: TestContext, kind: 'create' | 'update' | 'delete') {
    const { connect, snapshots } = setup(t);
    const run = await connect();
    const initial = await snapshots.read('a');
    const binding = 'a:1:file-a';
    const journal = new Compensation(binding);
    const args = kind === 'create' ? createArgs : { ...task('seed'), idempotency_key: 'race-' + kind,
        expected_snapshot_version: initial.version,
        ...(kind === 'delete' ? { user_confirmed: true } : { patch: { title: 'Updated' } }) };
    let id = '';
    let committed!: SyntheticSnapshot;
    const unrelated = { ...baseTask, id: 'other', title: 'Unrelated local edit' };
    const settings = new Map<string, unknown>();
    const db = { getPlans: async () => [{ id: 1, name: 'Synthetic plan' }],
        getAllTasks: async () => [baseTask, unrelated, initial.doc.entities['tasks:imported'].record],
        getSettings: async () => Object.fromEntries(settings), getSetting: async (key: string) => settings.get(key),
        setSetting: async (key: string, value: unknown) => { settings.set(key, value); } };
    for (const item of Object.values(initial.doc.entities).filter(row => row.table !== 'settings')) {
        await sync.markEntityDirty(db, item.table, item.id, item.record, { device_id: 'fake-client' });
    }
    const fakeDrive = {
        async downloadJsonFile(name: string) { return name === sync.SYNC_FILE_NAME ? (await snapshots.read('a')).doc : null; },
        async uploadJsonFile(name: string, stale: SyntheticSnapshot) {
            assert.equal(name, sync.SYNC_FILE_NAME);
            // The client already verified its base and is about to issue its unconditional PATCH.
            const result = ok(await run(names[kind], args));
            id = result.task_id;
            const verified = await snapshots.read('a');
            assert.equal(verified.version, result.snapshot_version);
            committed = verified.doc;
            journal.record(id, args.idempotency_key, initial.doc, committed);
            assert.equal(journal.inspect(binding, id, committed).status, 'intact');
            snapshots.legacyUpload('a', stale);
            return { id: 'synthetic-file' };
        }
    };
    const result = await sync.runAutoSync(db, fakeDrive, { device_id: 'fake-client' });
    assert.equal(result.status, 'synced');
    const overwritten = await snapshots.read('a');
    const key = 'tasks:' + id;
    assert.equal(overwritten.doc.tombstones[key], undefined);
    assert.deepEqual(overwritten.doc.entities[key], initial.doc.entities[key]);
    assert.equal(overwritten.doc.entities['tasks:other'].record.title, unrelated.title);
    const check = journal.inspect(binding, id, overwritten.doc);
    assert.equal(check.status, 'possible_rollback');
    return { snapshots, run, journal, binding, committed, id, key, overwritten, ticket: check.ticket, args };
}

const repairTime = '2026-01-01T10:00:00.000Z';
for (const kind of ['create', 'update', 'delete'] as const) {
    test(`legacy upload erases verified MCP ${kind}; detect and recover only the reviewed task`, async t => {
        const { snapshots, run, journal, binding, committed, id, key, overwritten, ticket, args } = await legacyRace(t, kind);
        const { doc, version } = overwritten;
        assert.equal(ok(await run(names[kind], args)).replayed, true);
        assert.equal((await snapshots.read('a')).version, version, 'receipt replay is not recovery');
        assert.throws(() => journal.propose(binding, id, doc, ticket, false, repairTime), /confirmation_required/);
        assert.throws(() => journal.inspect('a:2:file-a', id, doc), /connection_changed/);
        assert.throws(() => journal.inspect('b:1:file-b', id, doc), /connection_changed/);
        const candidate = journal.propose(binding, id, doc, ticket, true, repairTime);
        assert.equal(sync.validateSyncDocument(candidate), true);
        assert.deepEqual(candidate.entities[key]?.record, committed.entities[key]?.record);
        if (kind === 'delete') assert.equal(candidate.tombstones[key].last_synced_hash, doc.entities[key].hash);
        for (const [other, row] of Object.entries(doc.entities)) {
            if (other !== key) assert.deepEqual(candidate.entities[other], row);
        }
        assert.equal((await snapshots.read('a')).version, version, 'preview must not write');
        snapshots.legacyUpload('a', candidate);
        const verified = (await snapshots.read('a')).doc;
        assert.equal(journal.inspect(binding, id, verified).status, 'intact');
        assert.throws(() => journal.propose(binding, id, verified, ticket, true, repairTime), /stale_review/);
        if (kind === 'delete') denied(await run(names.get, task(id)), 'task_not_found');
        else assert.equal(ok(await run(names.get, task(id))).task.title, committed.entities[key].record.title);
        assert.deepEqual((await snapshots.read('b')).doc, fixture());

        // Immediate verification cannot prevent another stale upload.
        snapshots.legacyUpload('a', doc);
        assert.equal(journal.inspect(binding, id, (await snapshots.read('a')).doc).status, 'possible_rollback');
        assert.throws(() => journal.propose(binding, id, doc, ticket, true, repairTime), /stale_review/);
    });
}

test('do not automatically replay over user edits, intentional deletions, missing plans or forced restores', async t => {
    const { binding, id, key, overwritten, committed } = await legacyRace(t, 'create');
    const changed = structuredClone(committed);
    changed.entities[key].record.title = 'Later edit'; // Even a stale embedded hash must not mask the edit.
    const removed = structuredClone(overwritten.doc);
    removed.tombstones[key] = { table: 'tasks', id, deleted_at: repairTime,
        last_synced_hash: committed.entities[key].hash, source_device_id: 'fake-client' };
    const noPlan = structuredClone(overwritten.doc);
    delete noPlan.entities['plans:1'];
    const forced = structuredClone(overwritten.doc);
    forced.manifest.force = 'local_over_cloud';
    for (const doc of [changed, removed, noPlan, forced]) {
        const journal = new Compensation(binding);
        journal.record(id, 'create', fixture(), committed);
        const preview = journal.inspect(binding, id, overwritten.doc);
        assert.equal(preview.status, 'possible_rollback');
        const { ticket } = preview;
        assert.equal(journal.inspect(binding, id, doc).status, doc === removed ? 'later_delete' : 'review');
        assert.throws(() => journal.propose(binding, id, doc, ticket, true, repairTime), /stale_review/);
        assert.equal(journal.inspect(binding, id, overwritten.doc).status, 'review');
    }
});

test('a missed user deletion and a simple stale overwrite can give MCP exactly the same observations', async t => {
    const { snapshots, binding, id, key, overwritten, committed } = await legacyRace(t, 'create');
    const missed = new Compensation(binding);
    const seen = new Compensation(binding);
    for (const observer of [missed, seen]) observer.record(id, 'create', fixture(), committed);
    const local = structuredClone(committed);
    delete local.entities[key];
    local.tombstones[key] = { table: 'tasks', id, deleted_at: repairTime,
        last_synced_hash: committed.entities[key].hash, source_device_id: 'fake-client' };
    const deletion = sync.mergedCloudDocument(local, committed, sync.planSyncMerge(local, committed));
    snapshots.legacyUpload('a', deletion);
    assert.equal(seen.inspect(binding, id, deletion).status, 'later_delete');
    // A different client was already preparing this upload before either write.
    snapshots.legacyUpload('a', overwritten.doc);
    const after = await snapshots.read('a');
    assert.equal(after.version, overwritten.version);
    assert.equal(seen.inspect(binding, id, after.doc).status, 'review');
    assert.equal(missed.inspect(binding, id, after.doc).status, 'possible_rollback');
    assert.equal(after.doc.tombstones[key], undefined);
});

test('a forced upload marker disappears on the next ordinary v1 merge', async t => {
    const { binding, journal, id, committed } = await legacyRace(t, 'update');
    const settings = new Map<string, unknown>();
    const db = { getPlans: async () => [{ id: 1, name: 'Synthetic plan' }], getAllTasks: async () => [baseTask],
        getSettings: async () => Object.fromEntries(settings), getSetting: async (key: string) => settings.get(key),
        setSetting: async (key: string, value: unknown) => { settings.set(key, value); } };
    const { uploadDoc } = await sync.forceUploadLocalToCloud(db, {
        uploadJsonFile: async () => ({ id: 'synthetic-file' })
    }, { device_id: 'fake-client' });
    assert.equal(uploadDoc.manifest.force, 'local_over_cloud');
    const local = structuredClone(uploadDoc);
    local.entities['tasks:more'] = entity('tasks', { id: 'more', title: 'New' }, true);
    const next = sync.mergedCloudDocument(local, uploadDoc, sync.planSyncMerge(local, uploadDoc));
    assert.equal(next.manifest.force, undefined);
    const missed = new Compensation(binding);
    missed.record(id, 'update', fixture(), committed);
    assert.equal(missed.inspect(binding, id, next).status, 'possible_rollback');
    assert.equal(journal.inspect(binding, id, uploadDoc).status, 'review');
    assert.equal(journal.inspect(binding, id, next).status, 'review');
});

test('newer verified MCP deletion supersedes the original creation, including after receipt replay', async t => {
    const { snapshots, journal, run, binding, id, committed, overwritten, ticket } = await legacyRace(t, 'create');
    snapshots.legacyUpload('a', committed);
    const current = await snapshots.read('a');
    ok(await run(names.delete, { ...task(id), user_confirmed: true, idempotency_key: 'later-drop',
        expected_snapshot_version: current.version }));
    journal.record(id, 'later-drop', committed, (await snapshots.read('a')).doc);
    assert.equal(ok(await run(names.create, createArgs)).replayed, true);
    assert.equal(journal.inspect(binding, id, overwritten.doc).status, 'review');
    assert.throws(() => journal.propose(binding, id, overwritten.doc, ticket, true, repairTime), /stale_review/);
});

test('an intervening upload invalidates confirmation; an unconditional repair after the last check still loses data', async t => {
    const { snapshots, journal, binding, id, overwritten, ticket } = await legacyRace(t, 'update');
    const candidate = journal.propose(binding, id, overwritten.doc, ticket, true, repairTime);
    const newer = structuredClone(overwritten.doc);
    newer.entities['tasks:other'] = entity('tasks', { id: 'other', title: 'Newer local edit' });
    snapshots.legacyUpload('a', newer);
    assert.throws(() => journal.propose(binding, id, newer, ticket, true, repairTime), /stale_review/);
    // Model the failure if that independent edit lands between final check and PATCH.
    snapshots.legacyUpload('a', candidate);
    const observed = (await snapshots.read('a')).doc;
    assert.equal(journal.inspect(binding, id, observed).status, 'intact');
    assert.notDeepEqual(observed.entities['tasks:other'], newer.entities['tasks:other']);
});

test('MCP read-back cannot detect an unseen Chrome write overwritten by the original blind PATCH', async t => {
    // Use the MCP result as a prepared payload, without the synthetic store's atomic commit.
    const { snapshots, binding, id, committed, overwritten } = await legacyRace(t, 'update');
    const before = fixture();
    const observer = new Compensation(binding);
    snapshots.legacyUpload('a', overwritten.doc);
    assert.ok((await snapshots.read('a')).doc.entities['tasks:other']);
    snapshots.legacyUpload('a', committed);
    const verified = (await snapshots.read('a')).doc;
    assert.deepEqual(verified, committed);
    observer.record(id, 'update', before, verified);
    assert.equal(observer.inspect(binding, id, verified).status, 'intact');
    assert.equal(verified.entities['tasks:other'], undefined);
});

function revisionWindow(before: SyntheticSnapshot, middle: SyntheticSnapshot[], current: SyntheticSnapshot) {
    const docs = [before, ...middle, current];
    const bytes = docs.map(doc => Buffer.from(JSON.stringify(doc)));
    const rows = bytes.map((body, i) => ({ binding: 'a:1:file-a', id: 'rev-' + i,
        md5Checksum: checksum(body), keepForever: i > 0 && i < docs.length - 1 }));
    const downloads: string[] = [];
    return {
        base: { ...rows[0], bytes: bytes[0] },
        head: { ...rows.at(-1)!, bytes: bytes.at(-1)! },
        pages: [{ revisions: rows.slice(0, 2), nextPageToken: 'next' }, { revisions: rows.slice(2) }],
        readPinned(id: string) {
            downloads.push(id);
            return bytes[rows.findIndex(row => row.id === id)];
        },
        downloads
    };
}

test('revision metadata flags a concurrent upload but cannot recover a task without its body', async t => {
    const { committed, overwritten } = await legacyRace(t, 'update');
    const window = revisionWindow(fixture(), [overwritten.doc], committed);
    window.pages[0].revisions[1].keepForever = false;
    assert.equal(reviewWindow(window).status, 'metadata_only');
    assert.deepEqual(window.downloads, []);
    // A silently omitted intermediate revision has the same visible history as a quiet write.
    window.pages[0].revisions.pop();
    assert.equal(reviewWindow(window).status, 'no_intermediate_observed');
});

test('pinned Chrome revision recovers a lost new task as a draft without reverting the MCP edit', async t => {
    const { committed, overwritten, snapshots, run } = await legacyRace(t, 'update');
    const window = revisionWindow(fixture(), [overwritten.doc], committed);
    const result = reviewWindow(window);
    assert.equal(result.status, 'candidate');
    assert.equal(result.key, 'tasks:other');
    assert.deepEqual(result.entity, overwritten.doc.entities[result.key]);
    assert.deepEqual(window.downloads, ['rev-1']);
    assert.equal(committed.entities[result.key], undefined);
    const preview = structuredClone(committed);
    preview.entities[result.key] = result.entity;
    preview.manifest.entity_count = Object.keys(preview.entities).length;
    snapshots.legacyUpload('a', preview);
    assert.equal(ok(await run(names.get, task('other'))).task.title, 'Unrelated local edit');
    assert.equal(ok(await run(names.get, task('seed'))).task.title, 'Updated');
    assert.deepEqual(preview.entities['settings:sync-marker'], fixture().entities['settings:sync-marker']);
    assert.notEqual(reviewWindow(revisionWindow(fixture(), [overwritten.doc], preview)).status, 'candidate');
});

test('pinned history exposes a hidden deletion and blocks resurrection even when the last file has no marker', async t => {
    const { committed, overwritten, key, id, binding, journal, ticket } = await legacyRace(t, 'create');
    const deleted = structuredClone(committed);
    delete deleted.entities[key];
    deleted.tombstones[key] = { table: 'tasks', id, deleted_at: repairTime,
        last_synced_hash: committed.entities[key].hash, source_device_id: 'fake-client' };
    const window = revisionWindow(committed, [deleted], overwritten.doc);
    const review = reviewWindow(window);
    assert.equal(review.status, 'lost_delete');
    assert.deepEqual(review.keys, [key]);
    journal.observeDeletes(review.binding, review.keys);
    assert.throws(() => journal.propose(binding, id, overwritten.doc, ticket, true, repairTime), /stale_review/);
    assert.equal(journal.inspect(binding, id, overwritten.doc).status, 'review');
    assert.equal(overwritten.doc.tombstones[key], undefined);
    assert.equal(reviewWindow(revisionWindow(committed, [], overwritten.doc)).status, 'no_intermediate_observed');
});

test('revision drafts distinguish unrelated edits from concurrent changes, undo, forced restore and missing plans', () => {
    const base = fixture();
    const edit = structuredClone(base);
    edit.entities['tasks:seed'] = entity('tasks', { ...baseTask, title: 'Chrome edit' });
    const current = fixture();
    current.entities['tasks:other'] = entity('tasks', { ...baseTask, id: 'other' });
    const result = reviewWindow(revisionWindow(base, [edit], current));
    assert.equal(result.status, 'candidate');
    assert.equal(result.entity.record.title, 'Chrome edit');
    assert.equal(reviewWindow(revisionWindow(base, [edit, base], current)).status, 'review');
    const noPlan = structuredClone(current);
    delete noPlan.entities['plans:1'];
    assert.equal(reviewWindow(revisionWindow(base, [edit], noPlan)).status, 'review');
    current.entities['tasks:seed'] = entity('tasks', { ...baseTask, title: 'MCP edit' });
    assert.equal(reviewWindow(revisionWindow(base, [edit], current)).status, 'review');
    edit.manifest.force = 'local_over_cloud';
    assert.equal(reviewWindow(revisionWindow(base, [edit], base)).status, 'review');
});

test('a silently omitted deletion can produce a plausible but wrong draft even with all pages fetched', () => {
    const before = fixture();
    const created = fixture();
    created.entities['tasks:local'] = entity('tasks', { ...baseTask, id: 'local' });
    const deleted = fixture();
    deleted.tombstones['tasks:local'] = { table: 'tasks', id: 'local', deleted_at: repairTime,
        last_synced_hash: created.entities['tasks:local'].hash, source_device_id: 'fake-client' };
    const head = fixture();
    head.entities['tasks:seed'] = entity('tasks', { ...baseTask, title: 'MCP change' });
    const window = revisionWindow(before, [created, deleted], head);
    assert.equal(reviewWindow(window).status, 'lost_delete');
    window.pages[1].revisions.shift();
    const misleading = reviewWindow(window);
    assert.equal(misleading.status, 'candidate');
    assert.equal(misleading.key, 'tasks:local');
    assert.equal(head.entities['tasks:local'], undefined, 'a draft is never automatically applied');
});

test('history review rejects wrong bindings, incomplete pages, changed head and unavailable or corrupt bytes', () => {
    const window = revisionWindow(fixture(), [fixture()], fixture());
    const [first, last] = window.pages;
    const mid = first.revisions[1];
    mid.binding = 'b:1:file-b';
    assert.throws(() => reviewWindow(window), /connection_changed/);
    mid.binding = window.base.binding;
    assert.equal(reviewWindow({ ...window, pages: [first] }).status, 'window_incomplete');
    assert.equal(reviewWindow({ ...window, pages: [first, first, last] }).status, 'window_incomplete');
    assert.equal(reviewWindow({ ...window, readPinned: () => undefined }).status, 'unreadable');
    assert.equal(reviewWindow({ ...window, readPinned: () => Buffer.from('changed') }).status, 'unreadable');
    window.head.bytes = Buffer.from('changed');
    assert.equal(reviewWindow(window).status, 'anchor_mismatch');
});
