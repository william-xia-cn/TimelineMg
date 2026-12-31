import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { firestoreDouble } from './firestore-double.js';
import { scanSpace } from '../src/protection-scan.js';
import { Connections } from '../src/connection.js';
import { Google } from '../src/google.js';
import { CODEX_CLIENT, MANAGE_CLIENT, pilotSubject } from '../src/issuer.js';
import { pilotWriteGrants } from '../src/pilot-write-config.js';
import { createCloudMcp } from '../src/server.js';
import { TaskWrites } from '../src/task-writes.js';
import { Queries, snapshotDigest } from '../src/tasks.js';
import type { Caller, CredentialVault, Space, Store } from '../src/types.js';
import { FirestoreWriteJournal } from '../src/write-journal.js';
import type { WriteLogger } from '../src/write-observability.js';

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

function setup(writeLogger: WriteLogger = () => {}) {
    const { db, docs, hooks } = firestoreDouble();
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
    const sealed = new Map<string, string>();
    const vault: CredentialVault = {
        encrypt: async (context, plaintext) => {
            const ciphertext = 'sealed-synthetic-' + sealed.size;
            sealed.set(context + ':' + ciphertext, plaintext);
            return ciphertext;
        },
        decrypt: async (context, ciphertext) => {
            if (ciphertext === 'synthetic') return context;
            const data = sealed.get(context + ':' + ciphertext);
            if (!data) throw Error('invalid context');
            return data;
        }
    };
    const transports = new Map(['a', 'b', 'c'].map(suffix => [suffix, {
        bytes: Buffer.from(JSON.stringify(fixture())), version: 1, writes: 0, downloads: 0, downloadStatus: 200,
        onDownload: (_signal?: AbortSignal | null) => {}, onVersion: () => {},
        onUpload: (): void | Promise<void> => {}, uploadStatus: 200, listedId: 'fixture-file-' + suffix
    }]));
    let driveCalls = 0;
    const google = new Google({ clientId: 'fixture', clientSecret: 'fixture', redirectUri: 'https://example.invalid',
        fetch: async (input, init) => {
            const url = new URL(String(input)), method = init?.method;
            driveCalls++;
            if (url.hostname === 'oauth2.googleapis.com') {
                const spaceId = new URLSearchParams(init?.body as URLSearchParams).get('refresh_token');
                assert.match(spaceId ?? '', /^pilot-[abc]$/);
                return Response.json({ access_token: 'test-access-' + spaceId!.slice(-1) });
            }
            assert.equal(url.hostname, 'www.googleapis.com');
            const suffix = /^Bearer test-access-([abc])$/.exec(new Headers(init?.headers).get('Authorization') ?? '')?.[1];
            assert.ok(suffix);
            const file = 'fixture-file-' + suffix, transport = transports.get(suffix)!;
            if (url.pathname === '/drive/v3/files' && method === 'GET') {
                return Response.json({ files: [{ id: transport.listedId, name: 'timewhere-sync-v1.json' }] });
            }
            if (url.pathname === '/drive/v3/files/' + file && method === 'GET') {
                if (url.searchParams.get('alt') === 'media') {
                    transport.downloads++;
                    transport.onDownload(init?.signal);
                    return transport.downloadStatus === 200 ? new Response(new Uint8Array(transport.bytes)) :
                        Response.json({}, { status: transport.downloadStatus });
                }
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
            return Response.json({ id: file, headRevisionId: String(transport.version) }, { status: transport.uploadStatus });
        } });
    const writer = (enabled = ['a']) => {
        const env = Object.fromEntries(enabled.flatMap(suffix => {
            const key = 'TIMEWHERE_PILOT_' + suffix.toUpperCase() + '_WRITE';
            return [[key, '1'], [key + '_SUBJECT', pilotSubject('fixture-' + suffix)], [key + '_FILE_ID', 'fixture-file-' + suffix]];
        }));
        return new TaskWrites(pilotWriteGrants(env), store, google, vault, new FirestoreWriteJournal(db), undefined, writeLogger);
    };
    const grants = new Map([['pilot-a', { subject: a.subject, fileId: 'fixture-file-a' }]]);
    const scan = (now: number) => scanSpace({ grants, store, vault, google, db }, 'pilot-a', now);
    return { a, b, c, docs, hooks, writer, scan, transport: transports.get('a')!, transports, spaces, google, vault, store, driveCalls: () => driveCalls };
}
const data = { space_id: 'pilot-a', plan_id: 1, title: 'New', idempotency_key: 'create' };
const create = { kind: 'create', input: data } as const;
const reason = (code: string) => ({ reason: code });

function external(s: ReturnType<typeof setup>, edit: (doc: {
    entities: Record<string, ReturnType<typeof synthetic>>; tombstones: Record<string, unknown>;
}) => void) {
    const doc = JSON.parse(s.transport.bytes.toString());
    edit(doc);
    doc.cloud_updated_at = '2026-12-30T12:00:00.000Z';
    s.transport.bytes = Buffer.from(JSON.stringify(doc));
    s.transport.version++;
}

test('only the intended effect must survive unrelated edits, including a lost create response', async () => {
    const s = setup();
    s.transport.onUpload = () => {
        external(s, doc => { doc.entities['habits:h'].record.marker = 'changed'; });
        throw Error('lost response');
    };
    const created = await s.writer().execute(s.a, create);
    assert.equal(created.snapshot_version, snapshotDigest(s.transport.bytes));
    assert.equal(created.cloud_updated_at, '2026-12-30T12:00:00.000Z');
    const key = 'tasks:' + created.task_id;
    const edit = { kind: 'update', input: { task_id: created.task_id, space_id: data.space_id, idempotency_key: 'edit',
        expected_snapshot_version: created.snapshot_version, patch: { duration: 120 } } } as const;
    s.transport.onUpload = () => external(s, doc => { doc.entities[key].record.title = 'external'; });
    const updated = await s.writer().execute(s.a, edit);
    assert.equal(updated.snapshot_version, snapshotDigest(s.transport.bytes));
    assert.equal((await s.writer().execute(s.a, edit)).replayed, true);
    s.transport.onUpload = () => external(s, doc => { delete doc.entities['habits:h']; });
    const deleted = await s.writer().execute(s.a, { kind: 'delete', input: { task_id: created.task_id,
        space_id: data.space_id, idempotency_key: 'remove', expected_snapshot_version: updated.snapshot_version, user_confirmed: true } });
    assert.equal(deleted.snapshot_version, snapshotDigest(s.transport.bytes));
    assert.equal(s.transport.writes, 3);
    assert.equal(s.docs.has('timewhereMcpWriteLocks/pilot-a'), false);
    assert.equal([...s.docs.values()].filter(row => row.status === 'verified' &&
        (row.watch as { confirmation: string }).confirmation === 'target').length, 3);
    assert.deepEqual(await s.scan(Date.now() + 31_000), { superseded: 2, intact: 1 });
});

test('update replay checks actual changed fields and legacy dependent fields without rewriting', async () => {
    const s = setup();
    const original = await s.writer().execute(s.a, create);
    const key = 'tasks:' + original.task_id;
    const command = { kind: 'update', input: { task_id: original.task_id, space_id: data.space_id,
        idempotency_key: 'dates', expected_snapshot_version: original.snapshot_version,
        patch: { due_date: '2027-01-08', notes: 'private synthetic text' } } } as const;
    await s.writer().execute(s.a, command);
    const updated = s.transport.bytes;
    for (const field of ['start_date', 'deadline', 'due_date', 'notes']) {
        s.transport.bytes = updated;
        external(s, doc => { doc.entities[key].record[field] = null; });
        await assert.rejects(s.writer().execute(s.a, command), reason('replay_task_changed'));
    }
    assert.equal(s.transport.writes, 2);
    assert.doesNotMatch(JSON.stringify([...s.docs]), /private synthetic text|fixture-file/);
});

test('an unacknowledged upload cannot be confirmed by matching a pre-existing property', async () => {
    const s = setup();
    const original = await s.writer().execute(s.a, create);
    const before = s.transport.bytes;
    s.transport.onUpload = () => {
        s.transport.bytes = before;
        external(s, doc => { delete doc.entities['habits:h']; });
        throw Error('not delivered');
    };
    await assert.rejects(s.writer().execute(s.a, { kind: 'update', input: {
        task_id: original.task_id, space_id: data.space_id, idempotency_key: 'ambiguous',
        expected_snapshot_version: original.snapshot_version, patch: { duration: 45 }
    } }), reason('write_review_required'));
    assert.equal(s.docs.get('timewhereMcpWriteLocks/pilot-a')?.status, 'pending');
    await s.scan(Date.now() + 32_000);
    assert.equal(s.docs.get('timewhereMcpWriteLocks/pilot-a')?.status, 'pending');
    assert.equal(s.transport.writes, 2);
});

test('one snapshot per space: detect reversion vs a different value, newer writes supersede per field, never compensate', async () => {
    const s = setup();
    const first = await s.writer().execute(s.a, create);
    const key = 'tasks:' + first.task_id;
    const patch = (idempotency_key: string, changes: { duration: number; notes?: string }) =>
        s.writer().execute(s.a, { kind: 'update', input: { idempotency_key, task_id: first.task_id, space_id: data.space_id,
            expected_snapshot_version: snapshotDigest(s.transport.bytes), patch: changes } });
    await patch('first', { duration: 120, notes: 'private' });
    await patch('second', { duration: 75 });
    const now = Date.now();
    const reads = s.transport.downloads;
    assert.deepEqual(await s.scan(now), {});
    const parallel = await Promise.all([s.scan(now + 31_000), s.scan(now + 31_000)]);
    assert.equal(parallel.reduce((n, row) => n + (row.intact ?? 0), 0), 3);
    const after = s.transport.downloads;
    assert.ok(after - reads <= 2);
    assert.deepEqual(await s.scan(now + 181_000), { intact: 3 });
    assert.equal(s.transport.downloads, after);
    external(s, doc => { Object.assign(doc.entities[key].record, { notes: '', duration: 150 }); });
    assert.deepEqual(await s.scan(now + 601_000), { intact: 1, reverted: 1, changed: 1 });
    assert.equal(s.transport.downloads, after + 1);
    external(s, doc => { delete doc.entities[key]; });
    assert.deepEqual(await s.scan(now + 3_601_000), { missing: 3 });
    external(s, doc => { doc.tombstones[key] = { table: 'tasks', id: first.task_id, deleted_at: new Date().toISOString() }; });
    assert.deepEqual(await s.scan(now + 7_202_000), { deleted: 3 });
    assert.deepEqual(await s.scan(now + 86_401_000), { expired: 3 });
    assert.deepEqual(await s.scan(now + 86_402_000), {});
    assert.equal(s.transport.writes, 3);
});

test('delete monitoring distinguishes lost marker, reappearance and ambiguous states; no re-delete', async () => {
    const s = setup();
    const first = await s.writer().execute(s.a, create);
    const key = 'tasks:' + first.task_id;
    const before = s.transport.bytes;
    await s.writer().execute(s.a, { kind: 'delete', input: { task_id: first.task_id, space_id: data.space_id,
        expected_snapshot_version: first.snapshot_version, user_confirmed: true, idempotency_key: 'delete' } });
    const now = Date.now();
    external(s, doc => { delete doc.tombstones[key]; });
    assert.deepEqual(await s.scan(now + 31_000), { superseded: 1, marker_missing: 1 });
    s.transport.bytes = before;
    s.transport.version++;
    assert.deepEqual(await s.scan(now + 181_000), { reappeared: 1 });
    external(s, doc => { doc.tombstones[key] = {}; });
    assert.deepEqual(await s.scan(now + 86_401_000), { inconsistent: 1 });
    assert.equal(s.transport.writes, 2);
});

test('protection rejects an account switch and stops checking obsolete generations', async () => {
    const s = setup();
    await s.writer().execute(s.a, create);
    const now = Date.now() + 31_000;
    const calls = s.driveCalls();
    const space = s.spaces.get('pilot-a')!;
    space.ownerSubject = s.b.subject;
    await assert.rejects(s.scan(now), reason('access_denied'));
    space.ownerSubject = s.a.subject;
    space.generation++;
    assert.deepEqual(await s.scan(now), { binding_changed: 1 });
    assert.equal(s.driveCalls(), calls);
    assert.equal(s.transports.get('b')?.downloads, 0);
});

test('sampling cannot see a transient loss or distinguish a deliberate return to the old value', async () => {
    const s = setup();
    const created = await s.writer().execute(s.a, create);
    const key = 'tasks:' + created.task_id;
    const before = s.transport.bytes;
    await s.writer().execute(s.a, { kind: 'update', input: { space_id: data.space_id, task_id: created.task_id,
        idempotency_key: 'new-duration', expected_snapshot_version: created.snapshot_version, patch: { duration: 120 } } });
    const after = s.transport.bytes;
    const now = Date.now();
    s.transport.bytes = before;
    s.transport.version++;
    s.transport.bytes = after;
    s.transport.version++;
    assert.deepEqual(await s.scan(now + 31_000), { intact: 2 });
    s.transport.bytes = before;
    s.transport.version++;
    const stale = await s.scan(now + 181_000);
    s.transport.bytes = after;
    external(s, doc => { Object.assign(doc.entities[key].record, { duration: 45, updated_at: new Date().toISOString() }); });
    assert.deepEqual(stale, { intact: 1, reverted: 1 });
    assert.deepEqual(await s.scan(now + 601_000), stale);
    assert.equal(s.transport.writes, 2);
});

test('a failed read or changed binding while scanning does not close the check or release a lock', async () => {
    const s = setup();
    await s.writer().execute(s.a, create);
    const now = Date.now() + 31_000;
    const receipts = [...s.docs];
    s.transport.downloadStatus = 503;
    await assert.rejects(s.scan(now), reason('drive_unavailable'));
    s.transport.downloadStatus = 200;
    s.transport.onDownload = () => { s.spaces.get('pilot-a')!.generation++; };
    await assert.rejects(s.scan(now), reason('connection_changed'));
    assert.deepEqual([...s.docs], receipts);
    assert.equal(s.transport.writes, 1);
});

test('a lost update response followed by a different task edit confirms the unchanged target only', async () => {
    const s = setup();
    const first = await s.writer().execute(s.a, create);
    s.transport.onUpload = () => {
        external(s, doc => { delete doc.entities['habits:h']; });
        throw Error('lost response');
    };
    const command = { kind: 'update', input: { space_id: data.space_id, task_id: first.task_id,
        expected_snapshot_version: first.snapshot_version, patch: { duration: 120 }, idempotency_key: 'timeout' } } as const;
    const result = await s.writer().execute(s.a, command);
    assert.equal(result.snapshot_version, snapshotDigest(s.transport.bytes));
    assert.equal((await s.writer().execute(s.a, command)).replayed, true);
    assert.equal(s.docs.has('timewhereMcpWriteLocks/pilot-a'), false);
    assert.equal(s.transport.writes, 2);
});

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
            const added = await call('timewhere_task_create', { ...data, due_date: '2026-12-03' });
            assert.equal(added.status, 'ok');
            const lookup = { space_id: data.space_id, task_id: added.task_id };
            const found = await call('timewhere_task_get', lookup);
            assert.equal(found.snapshot_version, added.snapshot_version);
            assert.equal((found.task as unknown as Record<string, unknown>).duration, 45);
            const missingPlan = await call('timewhere_task_update', { ...lookup, expected_snapshot_version: found.snapshot_version,
                idempotency_key: 'missing-plan', patch: { plan_id: 99 } });
            assert.equal(missingPlan.reason, 'plan_not_found');
            const startedOn = await call('timewhere_task_update', { ...lookup, expected_snapshot_version: found.snapshot_version,
                idempotency_key: 'start-date-only', patch: { start_date: '2026-12-01' } });
            assert.equal(startedOn.status, 'ok');
            const dated = await call('timewhere_task_get', lookup);
            assert.deepEqual(dated.task, { ...found.task as unknown as Record<string, unknown>, start_date: '2026-12-01',
                updated_at: (dated.task as unknown as Record<string, unknown>).updated_at });
            assert.equal((dated.task as unknown as Record<string, unknown>).due_date, '2026-12-03');
            const done = await call('timewhere_task_complete', { ...lookup, expected_snapshot_version: dated.snapshot_version,
                idempotency_key: 'complete' });
            assert.equal(done.status, 'ok');
            const deleteArgs = { ...lookup, expected_snapshot_version: done.snapshot_version, idempotency_key: 'delete', user_confirmed: true };
            const deleted = await call('timewhere_task_delete', deleteArgs);
            assert.equal(deleted.status, 'ok');
            assert.equal((await call('timewhere_task_get', lookup)).reason, 'task_not_found');
            const repeatedDelete = await client.callTool({ name: 'timewhere_task_delete', arguments: {
                ...deleteArgs, expected_snapshot_version: deleted.snapshot_version
            } });
            assert.deepEqual(repeatedDelete.structuredContent, { ...deleted, replayed: true });
            const repeatedCreate = await client.callTool({ name: 'timewhere_task_create', arguments: { ...data, due_date: '2026-12-03' } });
            assert.equal(repeatedCreate.isError, true);
            assert.deepEqual(repeatedCreate.structuredContent, { status: 'error', reason: 'replay_task_missing' });
            const doc = JSON.parse(s.transport.bytes.toString()) as ReturnType<typeof fixture>;
            assert.deepEqual(doc.extension, fixture().extension);
            assert.deepEqual(doc.entities, fixture().entities);
            const local = { ...doc, entities: { ...doc.entities, ['tasks:' + added.task_id]:
                synthetic('tasks', { id: added.task_id }) }, tombstones: {} };
            assert.ok(sync.planSyncMerge(local, doc).apply_local.some((change: { action: string }) => change.action === 'delete_local'));
        } finally { await client.close(); }
    }
    assert.equal(s.transport.writes, 4);
});

test('MCP creates and updates literal notes only in the bound writable space', async t => {
    const events: Parameters<WriteLogger>[0][] = [];
    const s = setup(event => events.push(event));
    const transport = s.transports.get('b')!;
    const existing = { id: 'note-fixture', plan_id: 1, title: 'Synthetic', notes: 'Existing notes', description: 'Separate description',
        source: 'manual', progress: 'not_started', start_date: '2026-12-01', due_date: '2026-12-03',
        schedule_time: '10:00', checklist: [{ id: 'item', title: 'Check', completed: false }] };
    const doc = fixture();
    transport.bytes = Buffer.from(JSON.stringify({ ...doc, entities: { ...doc.entities, 'tasks:note-fixture': synthetic('tasks', existing) } }));
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const http = createCloudMcp({ origin: 'http://127.0.0.1', issuer: 'https://fixture.invalid', queries,
        connections: new Connections(s.store, s.google, s.vault), store: s.store, writes: s.writer(['a', 'b']),
        verify: async token => ({ a: s.a, b: s.b })[token] ?? null });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    const url = new URL(`http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`);
    const connect = async (name: string) => {
        const client = new Client({ name: 'fixture', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + name } } }));
        t.after(() => client.close());
        return client;
    };
    const a = await connect('a'), b = await connect('b');
    const call = (name: string, args: Record<string, unknown>) => b.callTool({ name, arguments: args });
    const space_id = 'pilot-b';
    const note = '  Example\nhttps://example.invalid/exam?a=1&b=2#start\n';
    const createArgs = { ...data, space_id, notes: note, due_date: '2026-12-04' };
    const catalog = (await b.listTools()).tools;
    assert.ok(catalog.find(tool => tool.name === 'timewhere_task_create')?.inputSchema.properties?.notes);
    const patchSchema = catalog.find(tool => tool.name === 'timewhere_task_update')?.inputSchema.properties?.patch as
        { properties?: Record<string, unknown> } | undefined;
    assert.ok(patchSchema?.properties?.notes);
    assert.equal((await call('timewhere_task_create', { ...createArgs, notes: 'x'.repeat(4097) })).isError, true);
    assert.equal(transport.writes, 0);
    const created = (await call('timewhere_task_create', createArgs)).structuredContent as { task_id: string; status: string };
    assert.equal(created.status, 'ok');
    const added = (await call('timewhere_task_get', { space_id, task_id: created.task_id })).structuredContent as
        { task: { notes: string; start_date: string; due_date: string; schedule_time: null } };
    assert.equal(added.task.notes, note);
    assert.equal(added.task.start_date, '2026-12-04');
    assert.equal(added.task.due_date, '2026-12-04');
    assert.equal(added.task.schedule_time, null);
    assert.deepEqual((await a.callTool({ name: 'timewhere_task_get', arguments: { space_id, task_id: created.task_id } })).structuredContent,
        { status: 'error', reason: 'access_denied' });
    assert.doesNotMatch(JSON.stringify((await call('timewhere_tasks_list', { space_id })).structuredContent), /example\.invalid|"notes"/);

    const args = { space_id, task_id: existing.id, idempotency_key: 'note-edit', expected_snapshot_version: snapshotDigest(transport.bytes),
        patch: { notes: existing.notes + '\n' + note } };
    assert.deepEqual((await a.callTool({ name: 'timewhere_task_update', arguments: args })).structuredContent,
        { status: 'error', reason: 'access_denied' });
    assert.deepEqual((await call('timewhere_task_update', { ...args, expected_snapshot_version: 'A'.repeat(43) })).structuredContent,
        { status: 'error', reason: 'snapshot_conflict' });
    assert.deepEqual((await call('timewhere_task_update', { ...args, task_id: 'mb' })).structuredContent,
        { status: 'error', reason: 'source_task_readonly' });
    const receipt = (await call('timewhere_task_update', args)).structuredContent as { snapshot_version: string; status: string };
    assert.equal(receipt.status, 'ok');
    assert.deepEqual((await call('timewhere_task_update', args)).structuredContent, { ...receipt, replayed: true });
    assert.deepEqual((await call('timewhere_task_update', { ...args, patch: { notes: '' } })).structuredContent,
        { status: 'error', reason: 'idempotency_conflict' });
    const updated = (await call('timewhere_task_get', { space_id, task_id: existing.id })).structuredContent as
        { task: { notes: string; description: string } };
    assert.equal(updated.task.notes, args.patch.notes);
    assert.equal(updated.task.description, existing.description);
    const { updated_at, ...stored } = JSON.parse(transport.bytes.toString()).entities['tasks:note-fixture'].record;
    assert.equal(typeof updated_at, 'string');
    assert.deepEqual(stored, { ...existing, notes: args.patch.notes });
    assert.equal(transport.writes, 2);
    const clear = await call('timewhere_task_update', { ...args, idempotency_key: 'clear-notes',
        expected_snapshot_version: receipt.snapshot_version, patch: { notes: '' } });
    assert.equal((clear.structuredContent as { status?: string } | undefined)?.status, 'ok');
    const cleared = (await call('timewhere_task_get', { space_id, task_id: existing.id })).structuredContent as typeof updated;
    assert.equal(cleared.task.notes, '');
    assert.equal(cleared.task.description, existing.description);
    assert.equal(transport.writes, 3);
    assert.equal(s.transport.writes, 0);
    assert.equal(s.transports.get('c')!.writes, 0);
    assert.doesNotMatch(JSON.stringify(events), /example\.invalid|Existing notes/);
});

test('MCP duration accepts bounded whole minutes and survives readback and client sync', async t => {
    const s = setup();
    const transport = s.transports.get('b')!;
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const http = createCloudMcp({ origin: 'http://127.0.0.1', issuer: 'https://fixture.invalid', queries,
        connections: new Connections(s.store, s.google, s.vault), store: s.store, writes: s.writer(['b']),
        verify: async () => s.b });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    const client = new Client({ name: 'fixture', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`),
        { requestInit: { headers: { Authorization: 'Bearer fixture' } } }));
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name: 'timewhere_task_' + name, arguments: args });
    const catalog = (await client.listTools()).tools;
    const createSchema = catalog.find(tool => tool.name === 'timewhere_task_create')?.inputSchema;
    const patchSchema = catalog.find(tool => tool.name === 'timewhere_task_update')?.inputSchema.properties?.patch as
        { properties?: Record<string, unknown> } | undefined;
    for (const schema of [createSchema?.properties?.duration, patchSchema?.properties?.duration]) {
        assert.ok(schema);
        assert.deepEqual({ ...schema as object, description: undefined },
            { type: 'integer', minimum: 5, maximum: 480, description: undefined });
    }
    const initial = JSON.parse(transport.bytes.toString());
    const createArgs = { ...data, space_id: 'pilot-b', duration: 90, notes: 'Keep this note' };
    const invalidDurations = [0, 4, 481, 90.5, '90', null];
    for (const duration of invalidDurations) {
        assert.equal((await call('create', { ...createArgs, duration })).isError, true);
    }
    assert.equal(transport.writes, 0);
    const createReply = await call('create', createArgs);
    assert.notEqual(createReply.isError, true);
    const created = createReply.structuredContent as { task_id: string; snapshot_version: string };
    const target = { space_id: createArgs.space_id, task_id: created.task_id };
    const read = async () => (await call('get', target)).structuredContent as
        { status: string; task: { duration: number; [field: string]: unknown }; snapshot_version: string };
    const added = await read();
    assert.equal(added.status, 'ok');
    assert.equal(added.task.duration, 90);
    assert.deepEqual((await call('create', createArgs)).structuredContent, { ...created, replayed: true });
    assert.deepEqual((await call('create', { ...createArgs, duration: 95 })).structuredContent,
        { status: 'error', reason: 'idempotency_conflict' });
    const flags = { ...target, expected_snapshot_version: added.snapshot_version, idempotency_key: 'duration-update' };
    for (const duration of invalidDurations) {
        assert.equal((await call('update', { ...flags, patch: { duration } })).isError, true);
    }
    assert.deepEqual((await call('update', { ...flags, task_id: 'mb', patch: { duration: 90 } })).structuredContent,
        { status: 'error', reason: 'source_task_readonly' });
    assert.equal(transport.writes, 1);

    const command = { ...flags, patch: { duration: 125 } };
    const changed = await call('update', command);
    assert.notEqual(changed.isError, true);
    assert.deepEqual((await call('update', command)).structuredContent,
        { ...changed.structuredContent as { status: string }, replayed: true });
    assert.deepEqual((await call('update', { ...command, patch: { duration: 135 } })).structuredContent,
        { status: 'error', reason: 'idempotency_conflict' });
    assert.deepEqual((await call('update', { ...command, idempotency_key: 'other-editor' })).structuredContent,
        { status: 'error', reason: 'snapshot_conflict' });
    const updated = await read();
    assert.deepEqual(updated.task, { ...added.task, duration: 125, updated_at: updated.task.updated_at });
    assert.notEqual((await call('update', { ...target, idempotency_key: 'rename',
        expected_snapshot_version: updated.snapshot_version, patch: { title: 'Renamed' } })).isError, true);
    assert.equal((await read()).task.duration, 125);
    assert.equal(transport.writes, 3);

    const cloud = JSON.parse(transport.bytes.toString());
    const key = 'tasks:' + target.task_id;
    assert.equal(cloud.entities[key].hash, sync.hashValue(cloud.entities[key].record));
    assert.equal(sync.validateSyncDocument(cloud), true);
    const localPlan = sync.planSyncMerge(initial, cloud);
    const clientTasks = new Map<string, { id: string; duration: number }>();
    const settings = new Map<string, unknown>();
    await sync.applyMergePlanToLocal({
        tasks: { get: async (id: string) => clientTasks.get(id), put: async (task: { id: string; duration: number }) => clientTasks.set(task.id, task) },
        getSetting: async (key: string) => settings.get(key), setSetting: async (key: string, value: unknown) => settings.set(key, value)
    }, localPlan, cloud);
    assert.deepEqual(clientTasks.get(target.task_id), cloud.entities[key].record);
    assert.equal(clientTasks.get(target.task_id)?.duration, 125);
    assert.equal(s.transport.writes, 0);
    assert.equal(s.transports.get('c')!.writes, 0);
});

test('MCP writes Beijing clock time independently of dates and preserves omitted fields', async t => {
    const s = setup();
    const space_id = 'pilot-b';
    s.spaces.get(space_id)!.timezone = 'Asia/Shanghai';
    const drive = s.transports.get('b')!;
    const original = { id: 'scheduled-fixture', title: 'Synthetic', plan_id: 1, source: 'manual',
        start_date: '2026-02-01', arranged_date: '2026-02-02', due_date: '2026-02-03', deadline: '2026-02-03',
        schedule_time: '14:30', duration: 65, notes: 'Fixture note', description: 'Separate detail',
        progress: 'in_progress', labels: [9], checklist: [{ id: 'item', title: 'Fixture item', checked: true }] };
    const doc = fixture();
    drive.bytes = Buffer.from(JSON.stringify({ ...doc, entities: { ...doc.entities,
        'tasks:scheduled-fixture': synthetic('tasks', original) } }));
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const http = createCloudMcp({ origin: 'http://127.0.0.1', issuer: 'https://fixture.invalid', queries,
        connections: new Connections(s.store, s.google, s.vault), store: s.store, writes: s.writer(['b']),
        verify: async () => s.b });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    const client = new Client({ name: 'fixture', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`),
        { requestInit: { headers: { Authorization: 'Bearer fixture' } } }));
    const call = (verb: string, args: Record<string, unknown>) =>
        client.callTool({ name: 'timewhere_task_' + verb, arguments: args });
    const catalog = (await client.listTools()).tools;
    const findSchema = (verb: string) => catalog.find(tool => tool.name === 'timewhere_task_' + verb)?.inputSchema.properties;
    const patchSchema = findSchema('update')?.patch as { properties?: Record<string, unknown> } | undefined;
    assert.ok(findSchema('create')?.schedule_time);
    assert.ok(patchSchema?.properties?.schedule_time);
    const read = async (task_id: string) => {
        const res = await call('get', { space_id, task_id });
        assert.equal((res.structuredContent as { status?: string } | undefined)?.status, 'ok');
        return res.structuredContent as { snapshot_version: string; task: Record<string, unknown> };
    };
    const before = await read(original.id);
    const edit = { space_id, task_id: original.id, expected_snapshot_version: before.snapshot_version, idempotency_key: 'time-only' };
    const newArgs = { ...data, space_id };
    for (const schedule_time of ['', '9:00', '24:00', '12:60', '09:00:00', '09:00+08:00', '09:00\n', 900]) {
        assert.equal((await call('create', { ...newArgs, schedule_time })).isError, true);
        assert.equal((await call('update', { ...edit, patch: { schedule_time } })).isError, true);
    }
    assert.equal(drive.writes, 0);
    assert.deepEqual((await call('update', { ...edit, task_id: 'mb', patch: { schedule_time: '09:00' } })).structuredContent,
        { status: 'error', reason: 'source_task_readonly' });
    const createdRes = await call('create', { ...newArgs, schedule_time: '09:00' });
    const created = createdRes.structuredContent as { status: string; task_id: string };
    assert.equal(created.status, 'ok');
    const fresh = (await read(created.task_id)).task;
    assert.equal(fresh.schedule_time, '09:00');
    assert.equal(fresh.start_date, null);
    assert.equal(fresh.due_date, null);

    const latest = await read(original.id);
    assert.deepEqual(latest.task, before.task);
    const update = { ...edit, expected_snapshot_version: latest.snapshot_version, patch: { schedule_time: '09:00' } };
    const receipt = await call('update', update);
    assert.equal((receipt.structuredContent as { status?: string } | undefined)?.status, 'ok');
    assert.deepEqual((await call('update', update)).structuredContent,
        { ...receipt.structuredContent as { status: string }, replayed: true });
    const after = await read(original.id);
    assert.deepEqual(after.task, { ...before.task, schedule_time: '09:00', updated_at: after.task.updated_at });
    const stored = JSON.parse(drive.bytes.toString()).entities['tasks:' + original.id].record;
    assert.deepEqual(stored, { ...original, schedule_time: '09:00', updated_at: after.task.updated_at });

    const dateOnly = await call('update', { ...edit, idempotency_key: 'date-only', expected_snapshot_version: after.snapshot_version,
        patch: { due_date: '2026-02-04' } });
    assert.equal((dateOnly.structuredContent as { status?: string } | undefined)?.status, 'ok');
    const later = await read(original.id);
    assert.deepEqual(later.task, { ...after.task, due_date: '2026-02-04', updated_at: later.task.updated_at });
    const clearTime = await call('update', { ...edit, idempotency_key: 'clear-time', expected_snapshot_version: later.snapshot_version,
        patch: { schedule_time: null } });
    assert.equal((clearTime.structuredContent as { status?: string } | undefined)?.status, 'ok');
    const cleared = await read(original.id);
    assert.deepEqual(cleared.task, { ...later.task, schedule_time: null, updated_at: cleared.task.updated_at });
    assert.equal(drive.writes, 4);
    assert.equal(s.transport.writes, 0);
    assert.equal(s.transports.get('c')!.writes, 0);
});

test('Drive journals replay across instances, reject conflicting keys, and keep unverified uploads blocked', async () => {
    const events: Parameters<WriteLogger>[0][] = [];
    const s = setup(event => events.push(event));
    const first = await s.writer().execute(s.a, create);
    assert.equal((await s.writer().execute(s.a, create)).task_id, first.task_id);
    await assert.rejects(s.writer().execute(s.a, { ...create, input: { ...data, title: 'Different' } }), reason('idempotency_conflict'));
    assert.equal(s.transport.writes, 1);
    const beforeSecond = s.transport.bytes;
    s.transport.onUpload = () => { s.transport.bytes = beforeSecond; throw Error('response lost'); };
    const second = { ...create, input: { ...data, idempotency_key: 'second' } };
    await assert.rejects(s.writer().execute(s.a, second), reason('write_review_required'));
    await assert.rejects(s.writer().execute(s.a, second), reason('write_review_required'));
    await assert.rejects(s.writer().execute(s.a, { ...create, input: { ...data, idempotency_key: 'third' } }), reason('write_review_required'));
    assert.equal(s.transport.writes, 2);
    assert.doesNotMatch(JSON.stringify([...s.docs]), /Protected|New|fixture-file/);
    assert.deepEqual(events.filter(event => event.event === 'task_write_result').map(({outcome, reason, alert}) => [outcome, reason, alert]), [
        ['verified', undefined, undefined], ['replayed', undefined, undefined], ['failed', 'idempotency_conflict', undefined],
        ...Array.from({length: 3}, () => ['failed', 'write_review_required', 'review_required'])
    ]);
    assert.doesNotMatch(JSON.stringify(events), /New|fixture-file|response lost|sealed-synthetic|task_id|snapshot_version/);
});

test('one same-request recovery read confirms an upload response loss or transient read-back failure', async t => {
    for (const mode of ['upload', 'upload_503', 'read_back'] as const) await t.test(mode, async () => {
        const events: Parameters<WriteLogger>[0][] = [];
        const s = setup(event => events.push(event));
        if (mode === 'upload') s.transport.onUpload = () => { throw Error('hidden upstream details'); };
        if (mode === 'upload_503') s.transport.uploadStatus = 503;
        s.transport.onDownload = signal => {
            if (mode === 'read_back' && s.transport.downloads === 2) throw Error('hidden upstream details');
            if (s.transport.downloads === (mode === 'read_back' ? 3 : 2)) assert.ok(signal && !signal.aborted);
        };
        const created = await s.writer().execute(s.a, create);
        assert.equal(created.snapshot_version, snapshotDigest(s.transport.bytes));
        assert.equal(s.transport.writes, 1);
        assert.equal(s.transport.downloads, mode === 'read_back' ? 3 : 2);
        assert.equal(s.docs.has('timewhereMcpWriteLocks/pilot-a'), false);
        assert.deepEqual(events.filter(e => e.event === 'task_write_phase_failure').map(e => [e.phase, e.reason]),
            [[mode === 'read_back' ? 'read_back' : 'upload', mode === 'upload_503' ? 'drive_unavailable' : 'upstream_unavailable']]);
        assert.doesNotMatch(JSON.stringify(events), /hidden upstream details|fixture-file|snapshot_version|task_id/);
        assert.equal((await s.writer().execute(s.a, create)).replayed, true);
        assert.equal(s.transport.writes, 1);
    });
});

test('recovery fails closed on changed binding, changed lock/evidence, third snapshot or second read failure', async t => {
    for (const mode of ['binding', 'lock', 'evidence', 'third', 'read_error'] as const) await t.test(mode, async () => {
        const s = setup();
        const lock = 'timewhereMcpWriteLocks/pilot-a';
        s.transport.onUpload = () => {
            if (mode === 'binding') {
                const space = s.spaces.get('pilot-a')!;
                s.spaces.set('pilot-a', { ...space, generation: space.generation + 1 });
            }
            if (mode === 'lock') s.docs.get(lock)!.key = 'different-owner';
            if (mode === 'evidence') s.docs.get(lock + '/operations/' + s.docs.get(lock)!.key)!.after = 'other';
            if (mode === 'third') s.transport.bytes = Buffer.from(JSON.stringify({ ...fixture(), extra: 1 }));
            if (mode === 'read_error') s.transport.downloadStatus = 503;
            throw Error('lost response');
        };
        await assert.rejects(s.writer().execute(s.a, create), reason('write_review_required'));
        assert.equal(s.transport.writes, 1);
        assert.equal(s.transport.downloads, mode === 'binding' ? 1 : 2);
        assert.equal(s.docs.get(lock)?.status, 'pending');
        assert.ok([...s.docs.values()].every(row => row.status === 'pending'));
        await assert.rejects(s.writer().execute(s.a, create), reason('write_review_required'));
        assert.equal(s.transport.writes, 1);
    });
});

test('an ambiguous completion only succeeds when the original atomic commit is readable', async t => {
    for (const committed of [true, false]) await t.test(String(committed), async () => {
        const s = setup();
        let failures = 0;
        s.hooks[committed ? 'afterCommit' : 'beforeCommit'] = next => {
            if (!failures && [...next.values()].some(row => row.status === 'verified')) {
                failures++;
                throw Error('hidden Firestore error');
            }
        };
        const run = s.writer().execute(s.a, create);
        if (committed) assert.equal((await run).snapshot_version, snapshotDigest(s.transport.bytes));
        else await assert.rejects(run, reason('write_review_required'));
        assert.equal(failures, 1);
        assert.equal(s.docs.has('timewhereMcpWriteLocks/pilot-a'), !committed);
        assert.equal(s.transport.writes, 1);
        assert.equal(s.transport.downloads, 2);
    });
});

test('an exhausted request budget leaves the original lock pending without a recovery read', async t => {
    const s = setup();
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    s.transport.onUpload = () => {
        elapsed = 41000;
        throw Error('lost response');
    };
    await assert.rejects(s.writer().execute(s.a, create), reason('write_review_required'));
    assert.equal(s.transport.writes, 1);
    assert.equal(s.transport.downloads, 1);
    assert.equal(s.docs.get('timewhereMcpWriteLocks/pilot-a')?.status, 'pending');
});

test('an old snapshot can erase a verified create; replay reads the head and fails without re-creating it', async () => {
    const events: Parameters<WriteLogger>[0][] = [];
    const s = setup(event => events.push(event));
    const original = s.transport.bytes;
    const created = await s.writer().execute(s.a, create);
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const target = { space_id: 'pilot-a', task_id: created.task_id };
    assert.equal((await queries.get(s.a, target)).task.id, created.task_id);
    const receipts = [...s.docs];

    s.transport.bytes = original;
    s.transport.version++;
    await assert.rejects(queries.get(s.a, target), reason('task_not_found'));
    const reads = s.transport.downloads;
    for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(s.writer().execute(s.a, create), reason('replay_task_missing'));
    }
    assert.equal(s.transport.downloads, reads + 2);
    assert.deepEqual([...s.docs], receipts);
    assert.deepEqual(events.slice(1).map(({ outcome, reason }) => [outcome, reason]),
        [['failed', 'replay_task_missing'], ['failed', 'replay_task_missing']]);
    await assert.rejects(queries.get(s.a, target), reason('task_not_found'));
    assert.equal(s.transport.writes, 1);
    assert.equal(s.transport.bytes, original);
});

test('replay fails closed on an unreadable document, lost update target, or lost delete marker', async () => {
    const s = setup();
    const writer = s.writer();
    const original = s.transport.bytes;
    const created = await writer.execute(s.a, create);
    const oldHead = s.transport.bytes;
    const id = created.task_id;
    const update = { kind: 'update', input: { space_id: data.space_id, task_id: id, idempotency_key: 'update-replay',
        expected_snapshot_version: created.snapshot_version, patch: { title: 'Updated' } } } as const;
    const updated = await writer.execute(s.a, update);
    assert.equal((await writer.execute(s.a, create)).task_id, id);
    s.transport.downloadStatus = 403;
    await assert.rejects(writer.execute(s.a, update), reason('drive_read_denied'));
    s.transport.downloadStatus = 200;
    s.transport.listedId = 'other-file';
    await assert.rejects(writer.execute(s.a, update), reason('sync_document_binding_changed'));
    s.transport.listedId = 'fixture-file-a';
    const deleted = { kind: 'delete', input: { space_id: data.space_id, task_id: id, idempotency_key: 'delete-replay',
        expected_snapshot_version: updated.snapshot_version, user_confirmed: true } } as const;
    await writer.execute(s.a, deleted);
    assert.equal((await writer.execute(s.a, deleted)).replayed, true);
    await assert.rejects(writer.execute(s.a, update), reason('replay_task_missing'));
    const receipts = [...s.docs];
    for (const bytes of [original, oldHead]) {
        s.transport.bytes = bytes;
        s.transport.version++;
        await assert.rejects(writer.execute(s.a, deleted), reason('replay_delete_not_confirmed'));
    }
    assert.equal(s.transport.writes, 3);
    assert.deepEqual([...s.docs], receipts);
});

test('a verified delete with a refreshed snapshot version replays read-only, including after a stale upload revives the task', async () => {
    const s = setup();
    const writer = s.writer();
    const created = await writer.execute(s.a, create);
    const oldSnapshot = JSON.parse(s.transport.bytes.toString());
    const remove = { kind: 'delete', input: { space_id: data.space_id, task_id: created.task_id, idempotency_key: 'delete-refreshed',
        expected_snapshot_version: created.snapshot_version, user_confirmed: true } } as const;
    const deleted = await writer.execute(s.a, remove);
    const receipts = [...s.docs];
    const retry = (expected_snapshot_version: string) => ({ ...remove, input: { ...remove.input, expected_snapshot_version } });
    const reads = s.transport.downloads;
    assert.notEqual(deleted.snapshot_version, remove.input.expected_snapshot_version);
    assert.deepEqual(await s.writer().execute(s.a, retry(deleted.snapshot_version)), { ...deleted, replayed: true });
    await assert.rejects(writer.execute(s.a, { ...retry(deleted.snapshot_version), input: {
        ...retry(deleted.snapshot_version).input, task_id: 'another-task' } }), reason('idempotency_conflict'));
    const update = { kind: 'update', input: { space_id: data.space_id, task_id: created.task_id,
        idempotency_key: remove.input.idempotency_key, expected_snapshot_version: deleted.snapshot_version, patch: { title: 'Changed action' } } } as const;
    await assert.rejects(writer.execute(s.a, update), reason('idempotency_conflict'));
    assert.equal(s.transport.downloads, reads + 1);

    const overwritten = Buffer.from(JSON.stringify({ ...oldSnapshot, cloud_updated_at: '2026-12-19T02:00:00Z' }));
    s.transport.bytes = overwritten;
    s.transport.version++;
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const head = await queries.get(s.a, { space_id: data.space_id, task_id: created.task_id }, true);
    assert.notEqual(head.snapshot_version, remove.input.expected_snapshot_version);
    assert.notEqual(head.snapshot_version, deleted.snapshot_version);
    assert.ok(head.snapshot_version);
    await assert.rejects(s.writer().execute(s.a, retry(head.snapshot_version)), reason('replay_delete_not_confirmed'));
    assert.equal(s.transport.downloads, reads + 3);
    assert.equal(s.transport.writes, 2);
    assert.equal(s.transport.bytes, overwritten);
    assert.deepEqual([...s.docs], receipts);
});

test('a refreshed version cannot replay an unverified delete or bypass a new delete precondition', async () => {
    const s = setup();
    const writer = s.writer();
    const created = await writer.execute(s.a, create);
    const remove = { kind: 'delete', input: { space_id: data.space_id, task_id: created.task_id,
        idempotency_key: 'pending-delete', expected_snapshot_version: created.snapshot_version, user_confirmed: true } } as const;
    await assert.rejects(writer.execute(s.a, { ...remove, input: { ...remove.input, expected_snapshot_version: 'A'.repeat(43) } }),
        reason('snapshot_conflict'));
    assert.equal(s.transport.writes, 1);

    const beforeDelete = s.transport.bytes;
    s.transport.onUpload = () => {
        s.transport.bytes = Buffer.from(JSON.stringify({ ...JSON.parse(beforeDelete.toString()), externalChange: true }));
        throw Error('response lost');
    };
    await assert.rejects(writer.execute(s.a, remove), reason('write_review_required'));
    assert.equal(s.transport.writes, 2);
    const reads = s.transport.downloads;
    const receipts = [...s.docs];
    await assert.rejects(s.writer().execute(s.a, { ...remove, input: { ...remove.input,
        expected_snapshot_version: snapshotDigest(s.transport.bytes) } }), reason('idempotency_conflict'));
    await assert.rejects(s.writer().execute(s.a, remove), reason('write_review_required'));
    assert.equal(s.transport.downloads, reads);
    assert.equal(s.transport.writes, 2);
    assert.deepEqual([...s.docs], receipts);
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

test('Drive task patches preserve omitted fields and never assign a missing plan on create', async () => {
    const s = setup();
    const writer = s.writer();
    const before = fixture();
    const original = {
        id: 'manual', source: 'manual', title: 'Original', plan_id: 1, bucket_id: 5,
        subject: 'Synthetic', notes: 'Synthetic notes', description: 'Synthetic link',
        labels: [1], checklist: [{ id: 'c', title: 'Check', completed: false }],
        start_date: '2026-12-01', arranged_date: '2026-12-02', due_date: '2026-12-03', deadline: '2026-12-03',
        schedule_time: '09:00', duration: 30, priority: 'high', progress: 'in_progress', status: 'in_progress',
        completed_at: null
    };
    const task = synthetic('tasks', original);
    const seed = { ...before, entities: { ...before.entities, 'tasks:manual': task } };
    s.transport.bytes = Buffer.from(JSON.stringify(seed));
    await assert.rejects(writer.execute(s.a, { kind: 'create', input: { ...data, plan_id: 99 } }), reason('plan_not_found'));
    assert.equal(s.transport.writes, 0);

    const cases = [
        { patch: { title: 'Renamed' }, changes: { title: 'Renamed' } },
        { patch: { due_date: '2026-12-04' }, changes: { due_date: '2026-12-04', deadline: '2026-12-04' } },
        { patch: { due_date: null }, changes: { due_date: null, deadline: null } },
        { patch: { progress: 'completed' as const }, changes: { progress: 'completed', status: 'completed' } }
    ];
    let expected: Record<string, unknown> = original;
    for (const [index, { patch, changes }] of cases.entries()) {
        await writer.execute(s.a, { kind: 'update', input: {
            space_id: data.space_id, task_id: original.id, idempotency_key: `partial-${index}`,
            expected_snapshot_version: snapshotDigest(s.transport.bytes), patch
        } });
        const doc = JSON.parse(s.transport.bytes.toString()) as typeof seed;
        const { updated_at, ...record } = doc.entities['tasks:manual'].record;
        assert.equal(typeof updated_at, 'string');
        expected = { ...expected, ...changes, ...('progress' in patch ? { completed_at: updated_at } : {}) };
        assert.deepEqual(record, expected);
        assert.deepEqual(doc.entities['tasks:mb'], before.entities['tasks:mb']);
        assert.deepEqual(doc.entities['plans:1'], before.entities['plans:1']);
        assert.deepEqual(doc.tombstones, before.tombstones);
    }
    assert.equal(s.transport.writes, cases.length);
});

test('manual task writes fill only an omitted empty date from the supplied date', async () => {
    const s = setup();
    const writer = s.writer();
    const first = '2026-12-01', second = '2026-12-03';
    type Dates = { start_date?: string | null; due_date?: string | null };
    const createCases: [Dates, (string | null)[]][] = [
        [{}, [null, null, null]],
        [{ start_date: first }, [first, first, first]],
        [{ due_date: second }, [second, second, second]],
        [{ start_date: first, due_date: second }, [first, second, second]],
        [{ start_date: first, due_date: null }, [first, null, null]]
    ];
    const read = (id: string) => JSON.parse(s.transport.bytes.toString()).entities['tasks:' + id].record;
    const dates = (id: string) => {
        const task = read(id);
        return [task.start_date, task.due_date, task.deadline];
    };
    const ids: string[] = [];
    for (const [i, [input, expected]] of createCases.entries()) {
        const receipt = await writer.execute(s.a, { kind: 'create', input: { ...data, ...input, idempotency_key: `date-create-${i}` } });
        ids.push(receipt.task_id);
        assert.deepEqual(dates(receipt.task_id), expected);
    }
    const edit = (task_id: string, patch: Dates & { title?: string }, step: string) => writer.execute(s.a, { kind: 'update', input: {
        space_id: data.space_id, task_id, patch, idempotency_key: 'date-update-' + step,
        expected_snapshot_version: snapshotDigest(s.transport.bytes)
    } });
    await edit(ids[0], { due_date: second }, 'fill-start');
    assert.deepEqual(dates(ids[0]), [second, second, second]);
    await edit(ids[0], { start_date: first }, 'keep-due');
    assert.deepEqual(dates(ids[0]), [first, second, second]);
    await edit(ids[0], { due_date: first }, 'keep-start');
    assert.deepEqual(dates(ids[0]), [first, first, first]);
    await edit(ids[0], { start_date: null, due_date: second }, 'clear-start');
    assert.deepEqual(dates(ids[0]), [null, second, second]);
    await edit(ids[0], { title: 'Only title' }, 'no-date-patch');
    assert.deepEqual(dates(ids[0]), [null, second, second]);
    await edit(ids[4], { start_date: second }, 'fill-due');
    assert.deepEqual(dates(ids[4]), [second, second, second]);
    const legacy = JSON.parse(s.transport.bytes.toString());
    delete legacy.entities['tasks:' + ids[4]].record.due_date;
    s.transport.bytes = Buffer.from(JSON.stringify(legacy));
    s.transport.version++;
    await edit(ids[4], { start_date: first }, 'keep-legacy-deadline');
    assert.deepEqual(dates(ids[4]), [first, undefined, second]);
});

test('moving an orphaned manual task keeps its ID and content and rejects invalid moves before uploading', async () => {
    const s = setup();
    const writer = s.writer(['b']);
    const transport = s.transports.get('b')!;
    const before = fixture();
    const original = {
        id: 'orphan', title: 'Fixture', plan_id: 99, bucket_id: null, labels: [], source: 'manual', subject: 'Old',
        subject_in_matrixview: 'Old mapping', notes: 'Fixture note https://example.invalid/note',
        description: 'Fixture description https://example.invalid/details', progress: 'completed', status: 'completed',
        completed_at: '2026-12-03T12:00:00Z', due_date: '2026-12-03', arranged_date: '2026-12-02',
        checklist: [{ id: 'check', completed: true }], custom_field: { retained: true }
    };
    const targetPlan = synthetic('plans', { id: 8, name: 'Fixture plan', subject: 'Destination', subject_in_matrixview: 'New mapping' });
    const attached = synthetic('tasks', { ...original, id: 'attached', plan_id: 1, bucket_id: 5, labels: [6] });
    const seed = { ...before, entities: { ...before.entities, 'plans:8': targetPlan,
        'buckets:5': synthetic('buckets', { id: 5, plan_id: 1 }), 'labels:6': synthetic('labels', { id: 6, plan_id: 1 }),
        'tasks:orphan': synthetic('tasks', original), 'tasks:attached': attached }, tombstones: { 'plans:1': { id: '1' } } };
    transport.bytes = Buffer.from(JSON.stringify(seed));
    const version = snapshotDigest(transport.bytes);
    const move = (task_id: string, plan_id: number, idempotency_key: string, expected_snapshot_version = version) => ({
        kind: 'update' as const, input: { space_id: 'pilot-b', task_id, idempotency_key, expected_snapshot_version, patch: { plan_id } }
    });
    await assert.rejects(writer.execute(s.a, move('orphan', 8, 'other-account')), reason('access_denied'));
    await assert.rejects(writer.execute(s.b, move('orphan', 8, 'stale', 'stale')), reason('snapshot_conflict'));
    await assert.rejects(writer.execute(s.b, move('orphan', 1, 'tombstoned')), reason('plan_not_found'));
    await assert.rejects(writer.execute(s.b, move('attached', 8, 'attached')), reason('plan_attachment_conflict'));
    await assert.rejects(writer.execute(s.b, move('mb', 8, 'protected')), reason('source_task_readonly'));
    assert.equal(transport.writes, 0);
    const receipt = await writer.execute(s.b, move('orphan', 8, 'move'));
    assert.equal(receipt.task_id, original.id);
    const doc = JSON.parse(transport.bytes.toString()) as typeof seed;
    const { ['tasks:orphan']: moved, ...untouched } = doc.entities;
    const { ['tasks:orphan']: _original, ...otherEntities } = seed.entities;
    assert.deepEqual(untouched, otherEntities);
    assert.deepEqual(doc.tombstones, seed.tombstones);
    const { updated_at, ...record } = moved.record;
    assert.equal(typeof updated_at, 'string');
    assert.deepEqual(record, { ...original, plan_id: 8, subject: 'Destination', subject_in_matrixview: 'New mapping' });
    assert.equal(moved.hash, sync.hashValue(moved.record));
    assert.equal((await writer.execute(s.b, move('orphan', 8, 'move'))).replayed, true);
    assert.equal(transport.writes, 1);
    assert.equal(s.transport.writes, 0);
    assert.equal(s.transports.get('c')!.writes, 0);
});

test('write configuration keeps legacy A, defaults B/C to read-only, and rejects bad or duplicate pins', () => {
    const env = { TIMEWHERE_PILOT_A_WRITE: '1', TIMEWHERE_PILOT_A_WRITE_SUBJECT: pilotSubject('fixture-a'),
        TIMEWHERE_PILOT_A_WRITE_FILE_ID: 'fixture-file-a', TIMEWHERE_PILOT_B_WRITE: '0' };
    assert.deepEqual([...pilotWriteGrants(env)], [['pilot-a', { subject: pilotSubject('fixture-a'), fileId: 'fixture-file-a' }]]);
    assert.equal(pilotWriteGrants({ TIMEWHERE_PILOT_C_WRITE_SUBJECT: pilotSubject('fixture-c') }).size, 0);
    assert.throws(() => pilotWriteGrants({ ...env, TIMEWHERE_PILOT_B_WRITE: 'true' }), /switch/);
    assert.throws(() => pilotWriteGrants({ ...env, TIMEWHERE_PILOT_B_WRITE: '1' }), /binding/);
    const both = { ...env, TIMEWHERE_PILOT_B_WRITE: '1', TIMEWHERE_PILOT_B_WRITE_SUBJECT: pilotSubject('fixture-b'),
        TIMEWHERE_PILOT_B_WRITE_FILE_ID: 'fixture-file-b' };
    assert.deepEqual([...pilotWriteGrants(both).keys()], ['pilot-a', 'pilot-b']);
    assert.throws(() => pilotWriteGrants({ ...both, TIMEWHERE_PILOT_B_WRITE_SUBJECT: env.TIMEWHERE_PILOT_A_WRITE_SUBJECT }), /duplicate/);
    assert.throws(() => pilotWriteGrants({ ...both, TIMEWHERE_PILOT_B_WRITE_FILE_ID: env.TIMEWHERE_PILOT_A_WRITE_FILE_ID }), /duplicate/);
    assert.throws(() => pilotWriteGrants({ ...both, TIMEWHERE_PILOT_B_WRITE_FILE_ID: '../fixture-file-b' }), /binding/);
});

test('HTTP task access, write tools and version metadata agree with the current space write grant', async t => {
    const s = setup();
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    const options = { origin: 'http://127.0.0.1', issuer: 'https://fixture.invalid', queries,
        connections: new Connections(s.store, s.google, s.vault), store: s.store, writes: s.writer(['a', 'b']),
        verify: async (token: string) => ({ a: s.a, b: s.b, c: s.c })[token] ?? null };
    const http = createCloudMcp(options);
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(() => { http.closeAllConnections(); http.close(); });
    const port = (http.address() as { port: number }).port;
    async function check(suffix: string, writable: boolean) {
        const client = new Client({ name: 'fixture', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`),
            { requestInit: { headers: { Authorization: 'Bearer ' + suffix } } }));
        try {
            const tools = (await client.listTools()).tools.map(tool => tool.name);
            assert.equal(tools.length, writable ? 11 : 4);
            for (const verb of ['create', 'update', 'delete', 'start', 'complete', 'reopen']) {
                assert.equal(tools.includes('timewhere_task_' + verb), writable);
            }
            const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
            const own = 'pilot-' + suffix;
            const foreign = suffix === 'a' ? 'pilot-b' : 'pilot-a';
            const task_access = writable ? 'read_write' : 'read';
            const listing = await call('timewhere_spaces_list', {});
            assert.deepEqual(listing.structuredContent, { status: 'ok', spaces: [{ space_id: own, alias: own,
                timezone: 'UTC', connected: true, permissions: ['tasks.read'], task_access }] });
            const status = await call('timewhere_space_status', { space_id: own });
            assert.notEqual(status.isError, true);
            const spaceStatus = status.structuredContent as Record<string, unknown>;
            assert.equal(spaceStatus.task_access, task_access);
            assert.deepEqual(spaceStatus.permissions, ['tasks.read']);
            const before = s.driveCalls();
            const deniedStatus = await call('timewhere_space_status', { space_id: foreign });
            assert.deepEqual(deniedStatus.structuredContent, { status: 'error', reason: 'access_denied' });
            assert.equal(s.driveCalls(), before);
            const response = await call('timewhere_task_get', { space_id: own, task_id: 'mb' });
            assert.notEqual(response.isError, true);
            const detail = response.structuredContent as Record<string, unknown> | undefined;
            assert.equal(typeof detail?.snapshot_version, writable ? 'string' : 'undefined');
            if (writable) {
                const denied = await call('timewhere_task_create', { ...data, space_id: foreign });
                assert.deepEqual(denied.structuredContent, { status: 'error', reason: 'access_denied' });
            }
        } finally { await client.close(); }
    }
    await check('a', true);
    await check('b', true);
    await check('c', false);
    options.writes = s.writer(['a', 'c']);
    await check('a', true);
    await check('b', false);
    await check('c', true);
    assert.ok([...s.transports.values()].every(drive => drive.writes === 0));
});

test('pins reject wrong owners, files, and missing grants before Drive; file changes cannot reach PATCH', async () => {
    const s = setup();
    const writer = s.writer(['a', 'b', 'c']);
    const bindings = s.spaces.get('pilot-b')!;
    const command = { ...create, input: { ...data, space_id: 'pilot-b' } };
    const initial = s.driveCalls();
    await assert.rejects(writer.execute(s.a, command), reason('access_denied'));
    await assert.rejects(writer.plans(s.c, 'pilot-b'), reason('access_denied'));
    const original = bindings.binding!;
    for (const binding of [undefined, { ...original, fileId: 'fixture-file-a' },
        { ...original, googleSubject: 'fixture-c' }]) {
        bindings.binding = binding;
        assert.equal(await writer.availableSpace(s.b), undefined);
        await assert.rejects(writer.execute(s.b, command), reason('access_denied'));
    }
    bindings.binding = original;
    const grants = bindings.grants;
    bindings.grants = [];
    await assert.rejects(writer.execute(s.b, command), reason('access_denied'));
    bindings.grants = grants;
    assert.equal(s.driveCalls(), initial);
    s.transports.get('b')!.listedId = 'fixture-file-a';
    await assert.rejects(writer.execute(s.b, command), reason('sync_document_binding_changed'));
    assert.ok([...s.transports.values()].every(drive => drive.writes === 0));
});

test('unverified B upload blocks only B; A and C keep writing and replay independently', async () => {
    const s = setup();
    const writer = () => s.writer(['a', 'b', 'c']);
    const b = { ...create, input: { ...data, space_id: 'pilot-b' } };
    const c = { ...create, input: { ...data, space_id: 'pilot-c' } };
    const bDrive = s.transports.get('b')!;
    const bBefore = bDrive.bytes;
    bDrive.onUpload = () => { bDrive.bytes = bBefore; throw Error('response lost'); };
    await assert.rejects(writer().execute(s.b, b), reason('write_review_required'));
    const [receiptA, receiptC] = await Promise.all([writer().execute(s.a, create), writer().execute(s.c, c)]);
    assert.ok(receiptA.task_id !== receiptC.task_id);
    assert.equal((await writer().execute(s.a, create)).task_id, receiptA.task_id);
    assert.equal((await writer().execute(s.c, c)).task_id, receiptC.task_id);
    await assert.rejects(writer().execute(s.b, b), reason('write_review_required'));
    assert.equal(s.docs.get('timewhereMcpWriteLocks/pilot-b')?.status, 'pending');
    assert.ok([...s.transports.values()].every(drive => drive.writes === 1));
});

test('newly enabled B and C can each create, update and delete only in their own bound document', async () => {
    const s = setup();
    const writer = s.writer(['a', 'b', 'c']);
    const queries = new Queries(s.store, s.google, s.vault, Buffer.alloc(32, 42));
    for (const suffix of ['b', 'c'] as const) {
        const caller = s[suffix];
        const space_id = 'pilot-' + suffix;
        const added = await writer.execute(caller, { kind: 'create', input: { ...data, space_id } });
        const target = { space_id, task_id: added.task_id };
        assert.equal((await queries.get(caller, target)).task.title, data.title);
        const updated = await writer.execute(caller, { kind: 'update', input: { ...target,
            expected_snapshot_version: added.snapshot_version, idempotency_key: 'update', patch: { progress: 'completed' } } });
        assert.equal((await queries.get(caller, target)).task.progress, 'completed');
        await writer.execute(caller, { kind: 'delete', input: { ...target, expected_snapshot_version: updated.snapshot_version,
            idempotency_key: 'delete', user_confirmed: true } });
        await assert.rejects(queries.get(caller, target), reason('task_not_found'));
        const own = s.transports.get(suffix)!;
        assert.equal(own.writes, 3);
        assert.ok(Object.hasOwn(JSON.parse(own.bytes.toString()).tombstones, 'tasks:' + added.task_id));
    }
    assert.equal(s.transport.writes, 0);
    assert.deepEqual(JSON.parse(s.transport.bytes.toString()), fixture());
});
