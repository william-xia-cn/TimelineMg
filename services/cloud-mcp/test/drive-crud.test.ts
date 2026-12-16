import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Firestore } from '@google-cloud/firestore';
import { Connections } from '../src/connection.js';
import { Google } from '../src/google.js';
import { CODEX_CLIENT, MANAGE_CLIENT, pilotSubject } from '../src/issuer.js';
import { createCloudMcp } from '../src/server.js';
import { TaskWrites } from '../src/task-writes.js';
import { Queries, snapshotDigest } from '../src/tasks.js';
import type { Caller, CredentialVault, Space, Store } from '../src/types.js';
import { FirestoreWriteJournal } from '../src/write-journal.js';

const sync = createRequire(import.meta.url)('../../../../extension/shared/js/google-sync.js');
const synthetic = (table: string, record: { id: string | number; [key: string]: unknown }) => {
    const id = String(record.id), hash: string = sync.hashValue(record);
    return { key: table + ':' + id, id, table, record, dirty: false, hash, last_synced_hash: hash };
};
const fixture = () => ({ schema: 'timewhere-sync-v1', version: 1, manifest: { source: 'fixture' }, extension: { retained: true },
    entities: {
        'plans:1': synthetic('plans', { id: 1, name: 'Synthetic' }),
        'habits:h': synthetic('habits', { id: 'h', marker: 'protected' }),
        'tasks:mb': synthetic('tasks', { id: 'mb', source: 'managebac', title: 'Protected', due_date: '2026-12-01' })
    }, tombstones: {} });

// Transactional fake, retained across simulated service instances. No production credentials or network.
function firestoreDouble() {
    type Ref = { key: string; collection(name: string): Collection };
    type Collection = { doc(id: string): Ref };
    const docs = new Map<string, Record<string, unknown>>();
    const collection = (prefix: string): Collection => ({ doc: id => ({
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
                update(ref: Ref, fields: Record<string, unknown>) { next.set(ref.key, { ...next.get(ref.key), ...fields }); },
                delete(ref: Ref) { next.delete(ref.key); }
            });
            docs.clear();
            for (const [key, value] of next) docs.set(key, value);
            return result;
        });
        queue = run.then(() => {}, () => {});
        return run;
    } } as unknown as Firestore;
    return { db, docs };
}

function setup() {
    const { db, docs } = firestoreDouble();
    const a: Caller = { subject: pilotSubject('fixture-a'), clientId: CODEX_CLIENT, scopes: ['tasks.read'] };
    const b: Caller = { ...a, subject: pilotSubject('fixture-b') };
    const c: Caller = { ...a, subject: pilotSubject('fixture-c') };
    const spaces = new Map<string, Space>([a, b, c].map((caller, index) => {
        const suffix = 'abc'[index], id = 'pilot-' + suffix, googleSubject = 'fixture-' + suffix;
        return [id, { id, alias: id, timezone: 'UTC', ownerSubject: caller.subject, generation: 1,
            grants: [{ clientId: CODEX_CLIENT, scopes: ['tasks.read'] }, { clientId: MANAGE_CLIENT, scopes: ['tasks.read'] }],
            googleSubject, binding: { fileId: 'fixture-file-' + suffix, googleSubject, encryptedRefreshToken: 'synthetic' } }];
    }));
    const unused = async (): Promise<never> => { throw Error('unused'); };
    const store: Store = { getSpace: async id => spaces.get(id) ?? null, listOwnedSpaces: async subject =>
        [...spaces.values()].filter(space => space.ownerSubject === subject), saveAttempt: unused,
        consumeAttempt: unused, connect: unused, disconnect: unused };
    const vault: CredentialVault = { encrypt: async () => 'sealed-synthetic', decrypt: async () => 'fixture' };
    const transport = { bytes: Buffer.from(JSON.stringify(fixture())), version: 1, writes: 0, onVersion: () => {},
        onUpload: (): void | Promise<void> => {} };
    const google = new Google({ clientId: 'fixture', clientSecret: 'fixture', redirectUri: 'https://example.invalid',
        fetch: async (input, init) => {
            const url = new URL(String(input)), method = init?.method;
            const file = 'fixture-file-a';
            if (url.hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'test-access' });
            assert.equal(url.hostname, 'www.googleapis.com');
            if (url.pathname === '/drive/v3/files' && method === 'GET') return Response.json({ files: [{ id: file, name: 'timewhere-sync-v1.json' }] });
            if (url.pathname === '/drive/v3/files/' + file && method === 'GET') {
                if (url.searchParams.get('alt') === 'media') return new Response(new Uint8Array(transport.bytes));
                transport.onVersion();
                return Response.json({ id: file, headRevisionId: String(transport.version),
                    md5Checksum: createHash('md5').update(transport.bytes).digest('hex'), spaces: ['appDataFolder'], trashed: false });
            }
            assert.equal(url.pathname, '/upload/drive/v3/files/' + file);
            assert.equal(method, 'PATCH');
            assert.equal(url.searchParams.get('uploadType'), 'media');
            assert.equal(new Headers(init?.headers).has('If-Match'), false);
            transport.writes++;
            transport.bytes = Buffer.from(init?.body as Uint8Array);
            transport.version++;
            await transport.onUpload();
            return Response.json({ id: file });
        } });
    const writer = () => new TaskWrites({ subject: a.subject, fileId: 'fixture-file-a' }, store, google, vault, new FirestoreWriteJournal(db));
    return { a, b, c, docs, writer, transport, spaces, google, vault, store };
}
const data = { space_id: 'pilot-a', plan_id: 1, title: 'New', idempotency_key: 'create' };
const create = { kind: 'create', input: data } as const;
const reason = (code: string) => ({ reason: code });

test('HTTP MCP exposes approved CRUD only to the bound pilot; mutations stay compatible with Chrome v1', async t => {
    const s = setup();
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const http = createCloudMcp({ origin: 'http://127.0.0.1', issuer: 'https://fixture.invalid', queries,
        connections: new Connections(s.store, s.google, s.vault), store: s.store, writes: s.writer(),
        verify: async token => ({ a: s.a, b: s.b, c: s.c, manage: { ...s.a, clientId: MANAGE_CLIENT } })[token] ?? null });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    const port = (http.address() as { port: number }).port;
    for (const alias of ['a', 'b', 'c', 'manage']) {
        const client = new Client({ name: 'fixture', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),
            { requestInit: { headers: { Authorization: 'Bearer ' + alias } } }));
        try {
            const tools = (await client.listTools()).tools.map(tool => tool.name);
            if (alias !== 'a') {
                assert.equal(tools.length, 4);
                assert.equal((await client.callTool({ name: 'timewhere_task_create', arguments: data })).isError, true);
                continue;
            }
            const call = async (name: string, args: Record<string, unknown>) => {
                const response = await client.callTool({ name, arguments: args });
                return response.structuredContent as Record<string, string>;
            };
            assert.equal(tools.length, 11);
            assert.equal((await call('timewhere_plans_list', { space_id: 'pilot-a' })).status, 'ok');
            const added = await call('timewhere_task_create', data);
            assert.equal(added.status, 'ok');
            const lookup = { space_id: data.space_id, task_id: added.task_id };
            const found = await call('timewhere_task_get', lookup);
            assert.equal(found.snapshot_version, added.snapshot_version);
            const done = await call('timewhere_task_complete', { ...lookup, expected_snapshot_version: found.snapshot_version,
                idempotency_key: 'complete' });
            assert.equal(done.status, 'ok');
            const deleted = await call('timewhere_task_delete', { ...lookup, expected_snapshot_version: done.snapshot_version,
                idempotency_key: 'delete', user_confirmed: true });
            assert.equal(deleted.status, 'ok');
            assert.equal((await call('timewhere_task_get', lookup)).reason, 'task_not_found');
            const doc = JSON.parse(s.transport.bytes.toString()) as ReturnType<typeof fixture>;
            assert.deepEqual(doc.extension, fixture().extension);
            assert.deepEqual(doc.entities, fixture().entities);
            const local = { ...doc, entities: { ...doc.entities, ['tasks:' + added.task_id]:
                synthetic('tasks', { id: added.task_id }) }, tombstones: {} };
            assert.ok(sync.planSyncMerge(local, doc).apply_local.some((change: { action: string }) => change.action === 'delete_local'));
        } finally { await client.close(); }
    }
    assert.equal(s.transport.writes, 3);
});

test('Drive journals replay across instances, reject conflicting keys, and keep unverified uploads blocked', async () => {
    const s = setup();
    const first = await s.writer().execute(s.a, create);
    assert.equal((await s.writer().execute(s.a, create)).task_id, first.task_id);
    await assert.rejects(s.writer().execute(s.a, { ...create, input: { ...data, title: 'Different' } }), reason('idempotency_conflict'));
    assert.equal(s.transport.writes, 1);
    s.transport.onUpload = () => { throw Error('response lost'); };
    const second = { ...create, input: { ...data, idempotency_key: 'second' } };
    await assert.rejects(s.writer().execute(s.a, second), reason('write_review_required'));
    await assert.rejects(s.writer().execute(s.a, second), reason('write_review_required'));
    await assert.rejects(s.writer().execute(s.a, { ...create, input: { ...data, idempotency_key: 'third' } }), reason('write_review_required'));
    assert.equal(s.transport.writes, 2);
    assert.doesNotMatch(JSON.stringify([...s.docs]), /Protected|New|fixture-file/);
});

test('transactional space lock blocks a second writer and an immediate overwrite fails read-back', async () => {
    const s = setup();
    let resolve!: () => void, uploaded!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    const entered = new Promise<void>(done => { uploaded = done; });
    const overwrite = s.transport.bytes;
    s.transport.onUpload = async () => { uploaded(); await promise; s.transport.bytes = overwrite; };
    const started = s.writer().execute(s.a, create);
    try {
        await entered;
        await assert.rejects(s.writer().execute(s.a, { ...create, input: { ...data, idempotency_key: 'concurrent' } }),
            reason('write_review_required'));
    } finally { resolve(); }
    await assert.rejects(started, reason('write_review_required'));
    assert.equal(s.transport.writes, 1);
    assert.equal(s.transport.bytes, overwrite);
});

test('pre-upload version and identity checks reject conflicts; ManageBac permits progress only', async () => {
    const s = setup();
    const writer = s.writer();
    let metadata = 0;
    s.transport.onVersion = () => { if (++metadata === 2) s.transport.version++; };
    await assert.rejects(writer.execute(s.a, create), reason('snapshot_conflict'));
    assert.equal(s.transport.writes, 0);
    await assert.rejects(writer.execute(s.b, create), reason('access_denied'));
    await assert.rejects(writer.execute(s.a, { ...create, input: { ...data, space_id: 'pilot-b' } }), reason('access_denied'));
    const input = { space_id: data.space_id, task_id: 'mb', expected_snapshot_version: snapshotDigest(s.transport.bytes), idempotency_key: 'status' };
    await assert.rejects(writer.execute(s.a, { kind: 'update', input: { ...input, patch: { due_date: null } } }), reason('source_task_readonly'));
    await assert.rejects(writer.execute(s.a, { kind: 'delete', input: { ...input, user_confirmed: true } }), reason('source_task_readonly'));
    await writer.execute(s.a, { kind: 'update', input: { ...input, patch: { progress: 'completed' } } });
    const doc = JSON.parse(s.transport.bytes.toString()) as ReturnType<typeof fixture>;
    const { hash, record } = doc.entities['tasks:mb'];
    assert.equal(record.progress, 'completed');
    assert.equal(record.title, 'Protected');
    assert.equal(record.due_date, '2026-12-01');
    assert.equal(hash, sync.hashValue(record));
    s.spaces.get('pilot-a')!.binding!.fileId = 'other';
    await assert.rejects(writer.execute(s.a, create), reason('access_denied'));
    assert.equal(s.transport.writes, 1);
});
