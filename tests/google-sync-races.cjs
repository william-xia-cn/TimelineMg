// Run after npm --prefix services/cloud-mcp run build. No network or user data.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const build = process.env.TIMEWHERE_MCP_TEST_BUILD || resolve(__dirname, '../services/cloud-mcp/build');
const { TaskWrites } = require(resolve(build, 'src/task-writes.js'));
const { FirestoreWriteJournal } = require(resolve(build, 'src/write-journal.js'));
const { firestoreDouble } = require(resolve(build, 'test/firestore-double.js'));
const { UploadCoordination } = require(resolve(build, 'test/prototype/upload-coordination.js'));
const { scanSpace } = require(resolve(build, 'src/protection-scan.js'));
const { digest, inspect, recoverySchema } = require(resolve(build, 'src/write-protection.js'));
const { CODEX_CLIENT, pilotSubject } = require(resolve(build, 'src/issuer.js'));
const { snapshotDigest } = require(resolve(build, 'src/tasks.js'));
const { ChromeSync } = require(resolve(build, 'src/chrome-sync.js'));
const { createCloudMcp } = require(resolve(build, 'src/server.js'));

const root = resolve(__dirname, '..');
const file = 'shared/js/google-sync.js';
function chrome(source, extras = {}) {
    const ctx = { TimeWherePlatform: { name: 'chrome-extension' }, ...extras };
    vm.runInNewContext(source, ctx);
    return ctx.TimeWhereGoogleSync;
}
const old = chrome(execFileSync('git', ['show', '687b90d:extension/' + file], { cwd: root, encoding: 'utf8' }));
const script = readFileSync(resolve(process.env.TIMEWHERE_UNPACKED || resolve(root, 'extension'), file), 'utf8');
const current = chrome(script);
const key = 'tasks:target';
const task = { id: 'target', plan_id: 1, source: 'manual', title: 'initial', duration: 45, notes: '' };

function table(...rows) {
    const data = new Map(rows.map(row => [row.id, structuredClone(row)]));
    return {
        toArray: async () => structuredClone([...data.values()]),
        get: async id => structuredClone(data.get(id)),
        put: async row => data.set(row.id, structuredClone(row)),
        delete: async id => data.delete(id)
    };
}

function device(api, name, store) {
    const settings = { google_sync_device_id: name };
    const db = {
        db: { plans: table({ id: 1, name: 'Synthetic' }), tasks: table(task, { ...task, id: 'other' }) },
        getSetting: async k => structuredClone(settings[k]),
        setSetting: async (k, v) => { settings[k] = structuredClone(v); }
    };
    const drive = {
        downloadJsonFile: async filename => filename === api.SYNC_FILE_NAME ? store.read() : null,
        uploadJsonFile: async (_, body) => store.write(name, Buffer.from(JSON.stringify(body)))
    };
    return {
        settings, db, drive,
        sync: () => api.runAutoSync(db, drive),
        async edit(patch, id = 'target') {
            const row = await db.db.tasks.get(id);
            if (patch) {
                Object.assign(row, patch);
                await db.db.tasks.put(row);
                await api.markEntityDirty(db, 'tasks', id, row);
            } else {
                await db.db.tasks.delete(id);
                await api.markEntityDeleted(db, 'tasks', id, row);
            }
        }
    };
}

// Use the actual TaskWrites preflight, mutation, upload and receipt checks.
// Only the transport, vault and Firestore backend are in memory.
function dependencies(store) {
    const subject = pilotSubject('synthetic'), fileId = 'fixture', id = 'pilot-a';
    const caller = { subject, clientId: CODEX_CLIENT, scopes: ['tasks.read'] };
    const space = { id, ownerSubject: subject, generation: 1, grants: [caller], googleSubject: 'synthetic',
        binding: { fileId, googleSubject: 'synthetic', encryptedRefreshToken: 'fixture' } };
    const google = {
        refresh: async () => null, findSyncFile: async () => ({ id: fileId }),
        downloadSyncFile: async () => store.bytes,
        syncFileContent: async () => ({ revision: String(store.rev),
            checksum: createHash('md5').update(store.bytes).digest('hex') }),
        replaceBoundSyncFile: async (_, __, bytes) => { await store.write('M', bytes); return String(store.rev); }
    };
    const { db, docs } = store.journal ?? firestoreDouble();
    const grants = new Map([[id, { fileId, subject }]]);
    const spaces = { getSpace: async () => space };
    const vault = { encrypt: async (_, value) => value, decrypt: async (_, value) => value };
    return { grants, store: spaces, google, vault, journal: new FirestoreWriteJournal(db), caller, id, db, docs, space };
}

function mcp(store, remove, create = false, probe) {
    const { grants, store: spaces, google, vault, journal, caller, id, db, docs } = store.deps || dependencies(store);
    const writer = new TaskWrites(grants, spaces, google, vault, journal, undefined, () => {},
        store.gateway && (space => store.gateway.recover(space)));
    store.scan = async (now = Date.now() + 31_000) => {
        const rev = store.rev;
        const counts = await scanSpace({ db, grants, store: spaces, google, vault }, id, now);
        assert.equal(store.rev, rev, 'scanner must never upload');
        return counts;
    };
    if (probe) probe.docs = docs;
    if (create) return writer.execute(caller, { kind: 'create', input: {
        space_id: id, plan_id: 1, title: 'added', idempotency_key: 'synthetic:races:create' } });
    const input = { task_id: 'target', space_id: id, expected_snapshot_version: probe?.base ?? snapshotDigest(store.bytes),
        idempotency_key: remove ? 'synthetic:races:delete' : 'synthetic:races:update' };
    return writer.execute(caller, remove ? { kind: 'delete', input: { ...input, user_confirmed: true } }
        : { kind: 'update', input: { ...input, patch: { notes: 'mcp' } } });
}

async function fixture() {
    const store = {
        rev: 0, bytes: null,
        read() { return this.bytes && JSON.parse(this.bytes); },
        async write(name, bytes) {
            if (this.gates) {
                this.gates[name].ready.resolve();
                await this.gates[name].release.promise;
            }
            this.bytes = bytes;
            this.rev++;
            return { id: 'fixture' };
        }
    };
    const O = device(old, 'O', store), N = device(current, 'N', store);
    await O.sync();
    await N.sync();
    return { O, N, store };
}

// Dry run only: distinguish proof of a stale branch from proof of intention.
// The hypothetical device entry is added only to an isolated in-memory copy,
// not to TaskWrites, the v1 encoder, or the scanner's production inputs.
function classifyBranch(op, doc, before, after, prior = {}) {
    const target = 'tasks:' + op.taskId;
    const record = doc.entities[target]?.record;
    const state = inspect(op, { record, tomb: doc.tombstones[target] });
    if (doc.manifest.force || Object.keys(prior).length) return 'contrary_evidence';
    if (!['reverted', 'missing', 'reappeared'].includes(state)) return 'not_a_rollback';
    if (before === after || !before || doc.devices?.['cloud-mcp']?.last_seen_at !== before) return 'unproven';
    if (digest(record ?? null) !== op.baseRecordHash) return 'changed_record';
    return 'stale_branch_only';
}

async function branchProbe(api, kind) {
    const { store } = await fixture();
    const marker = date => ({ device_id: 'cloud-mcp', last_seen_at: date });
    const before = '2026-12-01T00:00:00.000Z', after = '2026-12-01T00:00:01.000Z';
    const base = store.read();
    base.devices['cloud-mcp'] = marker(before);
    await store.write('base', Buffer.from(JSON.stringify(base)));

    // Capture a real upload built by the old/new client before the MCP commit.
    const delayed = device(api, 'delayed', store);
    // Bootstrap from the cloud so even 0.4.0 has a recorded last_synced_hash.
    delayed.db.db.tasks = table();
    await delayed.sync();
    await delayed.edit({ title: 'concurrent' }, 'other');
    let delayedBody;
    delayed.drive.uploadJsonFile = async (_, body) => {
        delayedBody = Buffer.from(JSON.stringify(body));
        return { status: 'not_configured' };
    };
    await delayed.sync();
    assert.ok(delayedBody);
    const probe = {};
    const result = await mcp(store, kind === 'delete', kind === 'create', probe);
    const [path, receipt] = [...probe.docs].find(([, row]) => row.status === 'verified');
    const op = recoverySchema.parse(JSON.parse(receipt.recovery));
    assert.equal(op.kind, kind);
    const confirmed = store.read();
    assert.equal(confirmed.devices['cloud-mcp'].last_seen_at, before, 'current MCP does not advance the marker');
    confirmed.devices['cloud-mcp'] = marker(after);
    const taskKey = 'tasks:' + result.task_id;
    const expected = { create: 'missing', update: 'reverted', delete: 'reappeared' }[kind];
    const traces = [];
    for (const contrary of [false, true]) {
        // Same receipt, same number of intervening writes, different intent.
        const fork = { ...store, bytes: Buffer.from(JSON.stringify(confirmed)) };
        const actor = device(api, 'actor', fork);
        if (contrary && kind === 'delete') {
            // Explicit restore from the pre-delete local copy, not a normal edit.
            const restored = await api.forceUploadLocalToCloud(actor.db, actor.drive);
            assert.equal(restored.status, 'uploaded');
            assert.equal(fork.read().manifest.force, 'local_over_cloud');
        } else {
            actor.db.db.tasks = table();
            await actor.sync();
            if (contrary) await actor.edit(kind === 'create' ? null : { notes: '' }, result.task_id);
            else await actor.edit({ notes: 'unrelated' }, 'other');
            assert.equal((await actor.sync()).status, 'synced');
        }
        const intermediate = fork.read();
        const mid = inspect(op, { record: intermediate.entities[taskKey]?.record, tomb: intermediate.tombstones[taskKey] });
        assert.equal(mid, contrary ? ({ create: 'deleted', update: 'reverted', delete: 'reappeared' })[kind] : 'intact');
        await fork.write('delayed', delayedBody);
        const head = fork.read();
        assert.equal(inspect(op, { record: head.entities[taskKey]?.record, tomb: head.tombstones[taskKey] }), expected);
        assert.equal(classifyBranch(op, head, before, before), 'unproven');
        assert.equal(classifyBranch(op, head, before, after), 'stale_branch_only');
        traces.push({ bytes: fork.bytes, rev: fork.rev, intermediate, mid });
    }
    const [loss, intentional] = traces;
    assert.notDeepEqual(loss.intermediate, intentional.intermediate);
    assert.equal(loss.rev, intentional.rev);
    assert.deepEqual(loss.bytes, intentional.bytes);
    // Branch the in-memory journal too: either see the middle write or miss it.
    const t = receipt.verifiedAt.getTime();
    for (const trace of traces) for (const sampled of [false, true]) {
        probe.docs.set(path, receipt);
        if (sampled) {
            store.bytes = Buffer.from(JSON.stringify(trace.intermediate));
            store.rev = trace.rev - 1;
            assert.deepEqual(await store.scan(t + 31_000), { [trace.mid]: 1 });
        }
        const prior = probe.docs.get(path).firstSeen;
        store.bytes = trace.bytes;
        store.rev = trace.rev;
        const contrarySeen = sampled && trace === intentional;
        assert.equal(classifyBranch(op, store.read(), before, after, prior),
            contrarySeen ? 'contrary_evidence' : 'stale_branch_only');
        for (const offset of [31_000, 181_000, 601_000, 3_601_000]) {
            if (sampled && offset === 31_000) continue;
            assert.deepEqual(await store.scan(t + offset), { [expected]: 1 });
        }
        assert.deepEqual(store.bytes, intentional.bytes);
        const observations = probe.docs.get(path).firstSeen;
        const signal = kind === 'delete' ? 'forceUpload' : intentional.mid;
        if (contrarySeen) assert.equal(observations[signal].revision, String(intentional.rev - 1));
        else assert.deepEqual(Object.keys(observations), [expected]);
    }
}

async function branchProbes() {
    for (const api of [old, current]) {
        for (const kind of ['create', 'update', 'delete']) await branchProbe(api, kind);
    }
    console.log('PASS 6 paired histories: indistinguishable final bytes and revision even with device markers and 4 checks');
}

const orders = ['ONM', 'OMN', 'NOM', 'NMO', 'MON', 'MNO'];
const lockPath = 'timewhereMcpWriteLocks/pilot-a';
const scope = digest(['pilot-a', pilotSubject('synthetic'), 1, 'fixture']);
function coordinator(store) {
    return new UploadCoordination(store.journal.db, 'pilot-a', () => scope);
}

// Gate the first upload, not the initial download. Waiting clients must
// discard their serialized candidate and run the real merge again on drift.
function coordinatedDevice(store, name, gate, gateway = false) {
    const client = device(current, name, store);
    client.db.db.tasks = table();
    const permit = coordinator(store);
    const send = client.drive.uploadJsonFile;
    const read = client.drive.downloadJsonFile;
    let base, rebases = 0;
    client.drive.downloadJsonFile = async file => {
        const doc = await read(file);
        if (file === current.SYNC_FILE_NAME) base = digest(doc);
        return doc;
    };
    client.drive.uploadJsonFile = async (file, body) => {
        gate.ready.resolve();
        await gate.release.promise;
        if (gateway) {
            const committed = await permit.submit(scope, base, Buffer.from(JSON.stringify(body)), {
                read: () => store.read(),
                send: bytes => store.write(name, bytes)
            });
            if (!committed) throw Object.assign(Error('replan'), { code: 'snapshot_conflict' });
            return { status: 'verified' };
        }
        const ticket = await permit.reserve(scope);
        const fresh = digest(store.read());
        if (!await permit.permit(ticket, base, fresh, digest(body))) {
            throw Object.assign(Error('replan'), { code: 'snapshot_conflict' });
        }
        const result = await send(file, body);
        await permit.confirm(ticket, digest(store.read()));
        return result;
    };
    const sync = async () => {
        try { return await client.sync(); }
        catch (err) {
            if (err.code !== 'snapshot_conflict') throw err;
            rebases++;
            return client.sync();
        }
    };
    return { ...client, sync, rebases: () => rebases };
}

const extension = 'a'.repeat(32);
const extensionOrigin = 'chrome-extension://' + extension;
const gatewayOrigin = 'https://synthetic.invalid';
// Independent, process-local stand-ins for the device key database. Actual
// IndexedDB persistence is exercised separately by the unpacked browser test.
function syntheticKeyStore() {
    let pair;
    return { open() {
        const open = { result: { close() {}, transaction() {
            const tx = { objectStore() { return {
                get() {
                    const read = { result: pair };
                    queueMicrotask(() => { read.onsuccess(); tx.oncomplete(); });
                    return read;
                },
                add(value) { assert.equal(value.privateKey.extractable, false); pair = value; }
            }; } };
            return tx;
        } } };
        queueMicrotask(() => open.onsuccess());
        return open;
    } };
}

async function signedDevice(store, name, gate) {
    const env = { TimeWherePlatform: { name: 'chrome-extension',
        syncGateway: { origin: gatewayOrigin, extension } }, location: { origin: extensionOrigin },
        crypto: require('node:crypto').webcrypto, TextEncoder, btoa, AbortSignal, URL, URLSearchParams,
        setTimeout, clearTimeout, indexedDB: syntheticKeyStore(), TimeWhereDB: { getSetting: async () => name } };
    const api = chrome(script, env);
    const client = device(api, name, store);
    client.db.db.tasks = table();
    let rebases = 0;
    client.enrollment = { ...await api.prepareSyncDevice(), space: 'pilot-a', generation: 1 };
    client.owner = 'synthetic';
    const adapter = api.createDriveAppDataClient({
        accountDb: client.db, authAdapter: { getToken: async () => ({ token: 'fake' }), invalidateToken: async () => {},
            getAccountInfo: async () => ({ account_key: client.owner }) },
        async fetchImpl(url, options) {
            if (url !== gatewayOrigin + '/sync/v1/commit') {
                assert.equal(options.method || 'GET', 'GET', 'no direct Drive writes');
                assert.equal(new URL(url).hostname, 'www.googleapis.com');
                return Response.json(url.endsWith('?alt=media') ? store.read() :
                    { files: [{ id: 'fixture', version: String(store.rev) }] });
            }
            if (gate) { gate.ready.resolve(); await gate.release.promise; }
            assert.equal(options.credentials, 'omit');
            assert.equal(options.redirect, 'error');
            assert.deepEqual(Object.keys(options.headers), ['Content-Type']);
            assert.ok(!options.body.includes('Bearer '));
            client.sent = JSON.parse(options.body);
            if (client.offline) throw new Error('offline');
            const result = await store.post(client.sent);
            if (result.reason === 'snapshot_conflict') rebases++;
            return Response.json(result, { status: result.reason ? 400 : 200 });
        }
    });
    assert.equal(adapter.coordinated, true);
    Object.assign(client.drive, adapter);
    return Object.assign(client, { rebases: () => rebases });
}

// The HTTP listener never has Google credentials or a network Drive adapter.
async function withGateway(run) {
    const options = { origin: gatewayOrigin };
    const http = createCloudMcp(options);
    await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
    try {
        await run((store, ...clients) => {
            store.deps = dependencies(store);
            store.gateway = options.chromeSync = new ChromeSync(store.deps, clients.map(c => c.enrollment), gatewayOrigin);
            store.post = async (body, origin = extensionOrigin) => {
                const res = await fetch('http://127.0.0.1:' + http.address().port + '/sync/v1/commit', {
                    method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
                return res.json();
            };
        });
    } finally { await new Promise(resolve => http.close(resolve)); }
}

async function coordinatedRace(order, mode, gateway, connect) {
    const { store } = await fixture();
    store.journal = firestoreDouble();
    const gates = Object.fromEntries([...order].map(name =>
        [name, { ready: Promise.withResolvers(), release: Promise.withResolvers() }]));
    const O = connect ? await signedDevice(store, 'O2', gates.O) : coordinatedDevice(store, 'O2', gates.O, gateway);
    const N = connect ? await signedDevice(store, 'N2', gates.N) : coordinatedDevice(store, 'N2', gates.N, gateway);
    if (connect) connect(store, O, N);
    await O.sync();
    await N.sync();
    const initial = snapshotDigest(store.bytes);
    await O.edit(mode === 'delete-O' ? null : mode === 'same-field' ? { notes: 'from-O' } : { title: 'from-O' },
        mode === 'other' ? 'other' : 'target');
    await N.edit(mode === 'delete-N' ? null : { duration: 90 });
    let rechecked = 0;
    const execute = async () => {
        gates.M.ready.resolve();
        await gates.M.release.promise;
        try {
            return await mcp(store, mode === 'delete-M', mode === 'create', { base: initial });
        } catch (e) {
            if (e.reason !== 'snapshot_conflict') throw e;
            rechecked++;
            // Simulate the caller's explicit re-read, never silently replace
            // an expected version in TaskWrites, or revive a deleted target.
            const doc = store.read();
            if (doc.tombstones[key]) return { status: 'deleted' };
            const record = doc.entities[key].record;
            assert.equal(record.id, task.id);
            assert.equal(record.plan_id, task.plan_id);
            assert.equal(record.source, task.source);
            if (record.notes !== task.notes) return { status: 'changed' };
            // A destructive request must not be re-issued against changed content.
            if (mode === 'delete-M' && digest(record) !== digest(task)) return { status: 'changed' };
            return mcp(store, mode === 'delete-M');
        }
    };
    const jobs = { O: O.sync(), N: N.sync(), M: execute() };
    await Promise.all([...order].map(name => Promise.race([gates[name].ready.promise,
        jobs[name].then(() => assert.fail('missing contender ' + name))])));
    for (const name of order) {
        gates[name].release.resolve();
        await jobs[name];
        assert.ok(!store.journal.docs.has(lockPath));
    }
    const result = await jobs.M;
    for (let i = 0; i < 3; i++) {
        await O.sync();
        await N.sync();
    }
    const doc = store.read();
    const removed = mode === 'delete-O' || mode === 'delete-N' || (mode === 'delete-M' && order.startsWith('M'));
    const staleDelete = mode === 'delete-M' && !removed;
    const firstEditor = mode === 'same-field' && order.indexOf('O') < order.indexOf('M');
    assert.equal(result.status, staleDelete || firstEditor ? 'changed' :
        removed && mode !== 'delete-M' && order.indexOf(mode.at(-1)) < order.indexOf('M') ? 'deleted' : 'ok');
    if (removed) {
        assert.ok(doc.tombstones[key] && !doc.entities[key]);
    } else {
        assert.ok(!doc.tombstones[key]);
        assert.equal(doc.entities[mode === 'other' ? 'tasks:other' : key].record.title,
            mode === 'same-field' ? task.title : 'from-O');
        assert.equal(doc.entities[key].record.duration, 90);
        assert.equal(doc.entities[key].record.notes, mode === 'create' || staleDelete ? '' : firstEditor ? 'from-O' : 'mcp');
        if (mode === 'same-field' && !firstEditor) {
            assert.ok(O.settings.google_sync_recovery.some(item => item.record.notes === 'from-O'));
        }
        if (mode === 'create') {
            assert.equal(doc.entities['tasks:' + result.task_id].record.title, 'added');
            assert.equal(Object.keys(doc.entities).filter(k => k.startsWith('tasks:')).length, 3);
        }
    }
    const rev = store.rev;
    for (const device of [O, N]) {
        assert.deepEqual(await device.db.db.tasks.get('target'), doc.entities[key]?.record);
        assert.equal(device.settings.google_sync_conflicts?.length || 0, 0);
        assert.equal((await device.sync()).status, 'up_to_date');
    }
    assert.equal(store.rev, rev);
    if (result.status === 'ok') assert.deepEqual(await store.scan(), { [removed && mode !== 'delete-M' ? 'deleted' : 'intact']: 1 });
    return { replanned: O.rebases() + N.rebases(), rechecked, status: result.status };
}

async function coordinationFaults() {
    const { store } = await fixture();
    store.journal = firestoreDouble();
    let now = Date.now(), binding = scope;
    const session = () => new UploadCoordination(store.journal.db, 'pilot-a', () => binding, () => now);
    const contender = session();
    const base = digest(store.read());
    const candidate = store.read();
    const row = candidate.entities[key];
    row.record.duration = 105;
    row.hash = row.last_synced_hash = current.hashValue(row.record);
    const expected = digest(candidate);
    const stale = await contender.reserve(scope);
    const initialRev = store.rev;
    await assert.rejects(mcp(store, false), { reason: 'write_busy' });
    await assert.rejects(session().reserve('wrong-binding'), { reason: 'connection_changed' });
    now += 31_000;
    const live = await session().reserve(scope);
    await assert.rejects(contender.permit(stale, base, base, expected), { reason: 'invalid_permit' });
    assert.equal(store.journal.docs.get(lockPath).key, live.key);
    assert.ok(await session().permit(live, base, base, expected));
    await assert.rejects(session().permit(live, base, base, expected), { reason: 'invalid_permit' });
    // A request may be on the wire even after the client times out.
    now += 86_400_000;
    await assert.rejects(session().reserve(scope), { reason: 'write_busy' });
    await assert.rejects(mcp(store, false), { reason: 'write_review_required' });
    await assert.rejects(session().confirm(live, digest(store.read())), { reason: 'write_review_required' });
    assert.equal(store.rev, initialRev);
    await store.write('late', Buffer.from(JSON.stringify(candidate)));
    await assert.rejects(session().confirm(stale, expected), { reason: 'write_review_required' });
    binding = 'new-generation';
    await assert.rejects(session().confirm(live, expected), { reason: 'write_review_required' });
    binding = scope;
    await session().confirm(live, digest(store.read()));
    await mcp(store, false);
    assert.equal(store.read().entities[key].record.duration, 105);
    assert.equal(store.read().entities[key].record.notes, 'mcp');
    assert.equal(store.rev, initialRev + 2);
    // Negative control: a timeout-only takeover would let these bytes erase
    // the subsequent write. Use a separate synthetic branch, never evict a lock.
    const unsafe = { ...store };
    await unsafe.write('late', Buffer.from(JSON.stringify(candidate)));
    assert.equal(unsafe.read().entities[key].record.notes, '');
    console.log('PASS expired reservation, changed binding, duplicate permit, pending timeout and late completion');
}

async function abandonedPermit() {
    const { store } = await fixture();
    store.journal = firestoreDouble();
    let now = Date.now();
    const service = new UploadCoordination(store.journal.db, 'pilot-a', () => scope, () => now);
    const base = digest(store.read());
    const permit = await service.reserve(scope);
    assert.ok(await service.permit(permit, base, base, digest('never sent')));
    // Crash immediately after receiving permission. The service cannot tell
    // this from a sent request that has not arrived at Drive yet.
    now += 86_400_000;
    await assert.rejects(service.reserve(scope), { reason: 'write_busy' });
    await assert.rejects(mcp(store, true), { reason: 'write_review_required' });
    assert.equal(digest(store.read()), base);
    assert.equal(store.journal.docs.get(lockPath).status, 'pending');
    console.log('LIMIT crash after permit: no upload, both cooperative writers still blocked');
}

async function gatewayFaults() {
    const { store } = await fixture();
    store.journal = firestoreDouble();
    const server = coordinator(store);
    const base = digest(store.read());
    const candidate = store.read();
    const row = candidate.entities[key];
    row.record.duration = 80;
    row.hash = row.last_synced_hash = current.hashValue(row.record);
    const bytes = Buffer.from(JSON.stringify(candidate));
    const onWire = Promise.withResolvers(), finish = Promise.withResolvers();
    const transport = {
        read: () => store.read(),
        send: async copy => {
            onWire.resolve();
            await finish.promise;
            await store.write('gateway', copy);
        }
    };
    // No reservation on the client. Disconnect after delivery while the
    // server is still alive; the independent handler must finish on its own.
    const rev = store.rev;
    const pending = server.submit(scope, base, bytes, transport);
    await Promise.race([onWire.promise, pending.then(() => assert.fail('expected gateway upload'))]);
    await assert.rejects(server.submit(scope, base, bytes, transport), { reason: 'write_busy' });
    await assert.rejects(mcp(store, false), { reason: 'write_review_required' });
    finish.resolve();
    assert.ok(await pending);
    assert.equal(store.journal.docs.has(lockPath), false);
    assert.equal(await server.submit(scope, base, bytes, transport), false, 'duplicate must not resubmit stale bytes');
    assert.equal(store.rev, rev + 1);
    await mcp(store, false);
    assert.equal(store.read().entities[key].record.duration, 80);
    assert.equal(store.read().entities[key].record.notes, 'mcp');
    // A worker that lost its response can still read the exact post-image.
    const changed = store.read();
    const next = changed.entities[key];
    next.record.duration = 85;
    next.hash = next.last_synced_hash = current.hashValue(next.record);
    assert.ok(await server.submit(scope, digest(store.read()), Buffer.from(JSON.stringify(changed)), {
        ...transport, send: async copy => { await store.write('gateway', copy); throw Error('lost response'); }
    }));
    assert.equal(store.journal.docs.has(lockPath), false);
    assert.equal(store.rev, rev + 3);
    // No post-image yet: even the server cannot conclude the upload failed.
    next.record.duration = 100;
    next.hash = next.last_synced_hash = current.hashValue(next.record);
    let late;
    await assert.rejects(server.submit(scope, digest(store.read()), Buffer.from(JSON.stringify(changed)), {
        ...transport, send: async copy => { late = copy; throw Error('timed out'); }
    }), { reason: 'write_review_required' });
    assert.equal(store.journal.docs.get(lockPath).status, 'pending');
    assert.equal(store.rev, rev + 3);
    await assert.rejects(mcp(store, true), { reason: 'write_review_required' });
    await store.write('gateway', late);
    assert.equal(store.read().entities[key].record.duration, 100);
    assert.equal(store.journal.docs.get(lockPath).status, 'pending');
    console.log('PASS gateway independent completion, stale duplicate, response loss; LIMIT delayed upload stays pending');
}

async function legacyBypass(gateway) {
    const { store, O } = await fixture();
    store.journal = firestoreDouble();
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    const send = O.drive.uploadJsonFile;
    O.drive.uploadJsonFile = async (...args) => {
        pending.resolve();
        await release.promise;
        return send(...args);
    };
    await O.edit({ title: 'legacy' }, 'other');
    const delayed = O.sync();
    await Promise.race([pending.promise, delayed.then(() => assert.fail('missing legacy upload'))]);
    const created = await mcp(store, false, true);
    const submitted = 'tasks:' + created.task_id;
    assert.ok(store.read().entities[submitted]);
    const gate = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
    gate.release.resolve();
    const N = coordinatedDevice(store, 'N3', gate, gateway);
    await N.sync();
    await N.edit({ duration: 90 });
    await N.sync();
    assert.ok(store.read().entities[submitted]);
    assert.equal(store.read().entities[key].record.duration, 90);
    release.resolve();
    assert.equal((await delayed).status, 'synced');
    assert.equal(store.read().entities['tasks:other'].record.title, 'legacy');
    assert.equal(store.read().entities[submitted], undefined);
    await N.sync();
    assert.equal(store.read().entities[submitted], undefined);
    assert.deepEqual(await store.scan(), { missing: 1 });
    console.log('LIMIT 0.4.0 bypass (' + (gateway ? 'gateway' : 'permit') + '): confirmed create disappears; scan detects it');
}

async function contention() {
    const { store } = await fixture();
    store.journal = firestoreDouble();
    const ready = Promise.withResolvers(), release = Promise.withResolvers();
    const N = coordinatedDevice(store, 'N3', { ready, release });
    await N.sync();
    await N.edit({ duration: 90 });
    const original = store.write;
    const onWire = Promise.withResolvers(), finish = Promise.withResolvers();
    store.write = async function(name, bytes) {
        if (name === 'M') { onWire.resolve(); await finish.promise; }
        return original.call(this, name, bytes);
    };
    const writing = mcp(store, false);
    await Promise.race([onWire.promise, writing.then(() => assert.fail('missing MCP upload'))]);
    const rev = store.rev;
    release.resolve();
    await assert.rejects(N.sync(), { reason: 'write_busy' });
    assert.equal(store.rev, rev);
    assert.equal(N.settings.google_sync_meta[key].dirty, true);
    assert.equal(store.journal.docs.get(lockPath).status, 'pending');
    finish.resolve();
    await writing;
    await N.sync();
    assert.equal(store.read().entities[key].record.notes, 'mcp');
    assert.equal(store.read().entities[key].record.duration, 90);
    assert.equal(store.rev, rev + 2);
    assert.equal((await N.sync()).status, 'up_to_date');
    console.log('PASS client retains edits while MCP is sending, re-reads and merges after release');
}

async function recoveryProbes(connect) {
    const { store } = await fixture();
    store.journal = firestoreDouble();
    const a = await signedDevice(store, 'A1');
    const b = await signedDevice(store, 'A2');
    connect(store, a, b);
    const { docs, hooks } = store.journal;
    const { journal, space, id } = store.deps;
    await a.sync();
    await b.sync();
    const base = store.rev;
    await a.edit({ title: 'pending' });
    a.offline = true;
    await assert.rejects(a.sync(), { code: 'google_write_unconfirmed' });
    assert.equal(a.settings.google_sync_meta[key].dirty, true);
    assert.equal(store.rev, base);
    assert.equal(docs.size, 0);
    assert.equal((await store.post(a.sent, 'chrome-extension://' + 'z'.repeat(32))).reason, 'invalid_origin');
    assert.equal((await store.post({ ...a.sent, time: 0 })).reason, 'access_denied');
    const tampered = structuredClone(a.sent);
    tampered.delta.put[0].record.title = 'tampered';
    assert.equal((await store.post(tampered)).reason, 'access_denied');
    assert.equal((await store.post({ ...a.sent, space: 'pilot-b' })).reason, 'invalid_delta');
    space.generation++;
    assert.equal((await store.post(a.sent)).reason, 'access_denied');
    space.generation--;
    space.binding.fileId = 'different';
    assert.equal((await store.post(a.sent)).reason, 'access_denied');
    space.binding.fileId = 'fixture';
    a.owner = 'changed';
    await assert.rejects(a.sync(), { code: 'account_mismatch' });
    a.owner = 'synthetic';
    const wrong = await signedDevice(store, 'A3');
    wrong.owner = 'foreign';
    connect(store, a, b, wrong);
    await wrong.sync();
    await wrong.edit({ title: 'wrong account' });
    await assert.rejects(wrong.sync(), { code: 'sync_gateway_rejected' });
    connect(store, b);
    assert.equal((await store.post(a.sent)).reason, 'access_denied');
    assert.equal(store.rev, base);
    assert.equal(docs.size, 0);
    connect(store, a, b);
    a.offline = false;
    assert.equal((await a.sync()).status, 'synced');
    assert.equal((await store.post(a.sent)).replayed, true);
    assert.equal(store.rev, base + 1);
    console.log('PASS offline dirty edit, owner/file/generation/origin, tampering, device revocation and duplicate');

    // Worker dies before dispatch authorization: the replacement lease has
    // the same operation key, but delayed calls from the first cannot use it.
    const op = digest(['isolated']), fingerprint = digest(['reservation']);
    await journal.acquire(id, op, fingerprint, undefined, 'first');
    await journal.outstanding(id, Date.now() + 121000);
    assert.ok(!docs.has(lockPath));
    await journal.acquire(id, op, fingerprint, undefined, 'second');
    await assert.rejects(journal.cancel(id, op, 'first'), { reason: 'write_review_required' });
    await assert.rejects(journal.prepare(id, op, { attempt: 'first' }), { reason: 'write_review_required' });
    assert.equal(docs.get(lockPath).attempt, 'second');
    await journal.cancel(id, op, 'second');
    // Upload was dispatched and timed out, then arrived after a restart.
    let late, dispatches = 0;
    a.offline = true;
    await a.edit({ title: 'offline before late commit' });
    await assert.rejects(a.sync(), { code: 'google_write_unconfirmed' });
    a.offline = false;
    store.deps.google.replaceBoundSyncFile = async (_, __, bytes) => {
        dispatches++;
        late = bytes;
        throw Error('network');
    };
    await a.edit({ title: 'late commit' });
    await assert.rejects(a.sync(), { code: 'google_write_unconfirmed' });
    assert.equal(docs.get(lockPath).status, 'pending');
    await a.edit({ title: 'newer while pending' });
    assert.ok(await journal.outstanding(id, Date.now() + 86400000));
    connect(store, a, b);
    await assert.rejects(mcp(store, false), { reason: 'write_busy' });
    for (let i = 0; i < 12; i++) await assert.rejects(a.sync(), { code: 'google_write_unconfirmed' });
    assert.equal(a.settings.google_sync_meta[key].pending_uploads.length, 2);
    await b.edit({ duration: 110 });
    await assert.rejects(b.sync(), { code: 'google_write_unconfirmed' });
    assert.equal(dispatches, 1);
    assert.equal(store.rev, base + 1);
    await store.write('late', late);
    store.deps.space.generation++;
    await assert.rejects(store.gateway.recover(id), { reason: 'access_denied' });
    assert.equal(docs.get(lockPath).status, 'pending');
    store.deps.space.generation--;
    await store.gateway.recover(id);
    assert.ok(!docs.has(lockPath));
    assert.equal(store.rev, base + 2);
    await b.sync();
    await a.sync();
    assert.equal(store.read().entities[key].record.duration, 110);
    assert.equal(store.read().entities[key].record.title, 'newer while pending');
    assert.equal(a.settings.google_sync_meta[key].pending_uploads, undefined);
    assert.equal((await store.post(b.sent)).reason, 'snapshot_conflict');
    assert.equal(store.rev, base + 4);
    console.log('PASS abandoned preflight fenced, pending never expires, late commit verified across restart without resending');

    // Break the post-upload receipt transaction, then recover from another
    // service instance with only Drive and the journal as evidence.
    hooks.beforeCommit = next => {
        if (docs.get(lockPath)?.status === 'pending' && !next.has(lockPath)) throw Error('receipt unavailable');
    };
    const probe = { base: snapshotDigest(store.bytes) };
    await assert.rejects(mcp(store, false, false, probe), { reason: 'write_review_required' });
    assert.equal(docs.get(lockPath).status, 'pending');
    hooks.beforeCommit = () => {};
    connect(store, a, b);
    assert.equal((await mcp(store, false, false, probe)).replayed, true);
    assert.ok(!docs.has(lockPath));
    assert.deepEqual(await store.scan(), { intact: 1 });
    assert.equal(store.rev, base + 5);
    store.deps.space.generation++;
    assert.equal((await mcp(store, false, true)).status, 'ok');
    assert.equal(store.rev, base + 6);
    console.log('PASS MCP restart restores atomic watch + receipt, stale enrollment does not disable an authorized MCP');
}

async function liveContention(connect) {
    for (const first of ['mcp', 'chrome']) {
        const { store } = await fixture();
        store.journal = firestoreDouble();
        const a = await signedDevice(store, 'A1'), b = await signedDevice(store, 'A2');
        assert.throws(() => connect(store, a, a), { reason: 'access_denied' });
        connect(store, a, b);
        await a.sync();
        await b.sync();
        const revision = store.rev;
        await a.edit({ title: 'chrome' });
        await b.edit({ duration: 125 });
        const arrived = Promise.withResolvers(), resume = Promise.withResolvers();
        const upload = store.deps.google.replaceBoundSyncFile;
        let attempts = 0;
        store.deps.google.replaceBoundSyncFile = async (...args) => {
            attempts++;
            arrived.resolve();
            await resume.promise;
            return upload(...args);
        };
        const job = first === 'chrome' ? a.sync() : mcp(store, false);
        await Promise.race([arrived.promise, job.then(() => assert.fail('no in-flight upload'))]);
        try {
            if (first === 'chrome') await assert.rejects(mcp(store, false), { reason: 'write_busy' });
            else await assert.rejects(a.sync(), { code: 'google_write_unconfirmed' });
            await assert.rejects(b.sync(), { code: 'google_write_unconfirmed' });
            assert.equal(attempts, 1);
            assert.equal(store.rev, revision);
            assert.equal(store.journal.docs.get(lockPath).status, 'pending');
        } finally { resume.resolve(); }
        await job;
        if (first === 'chrome') await mcp(store, false);
        else await a.sync();
        await b.sync();
        await a.sync();
        assert.equal(attempts, 3);
        assert.equal(store.rev, revision + 3);
        assert.ok(!store.journal.docs.has(lockPath));
        const final = store.read().entities[key].record;
        assert.deepEqual([final.title, final.notes, final.duration], ['chrome', 'mcp', 125]);
        assert.deepEqual(await a.db.db.tasks.get('target'), final);
        assert.deepEqual(await b.db.db.tasks.get('target'), final);
    }
    console.log('PASS in-flight Chrome and MCP contention: one dispatch at a time; all three edits converge');
}

async function coordinationProbes(connect) {
    if (connect) {
        await recoveryProbes(connect);
        await liveContention(connect);
    }
    await coordinationFaults();
    await abandonedPermit();
    await contention();
    await gatewayFaults();
    await legacyBypass(false);
    await legacyBypass(true);
    const totals = {};
    for (const mode of ['same', 'same-field', 'other', 'create', 'delete-M', 'delete-O', 'delete-N']) {
        const row = totals[mode] = { runs: 0, replanned: 0, rechecked: 0, ok: 0, deleted: 0, changed: 0 };
        for (const order of orders) {
            const result = await coordinatedRace(order, mode, false);
            const gateway = await coordinatedRace(order, mode, true);
            assert.deepEqual(gateway, result, mode + ' ' + order);
            if (connect) assert.deepEqual(await coordinatedRace(order, mode, true, connect), result, mode + ' ' + order);
            row.runs++;
            row.replanned += result.replanned;
            row.rechecked += result.rechecked;
            row[result.status]++;
        }
    }
    console.log('Permit and gateway matched, 42 orderings per variant', connect ? '(including signed HTTP)' : '');
    console.table(totals);
}

const outcomes = {};
async function race(order, deletion, independent, observe, upgraded = false, create = false) {
    const f = await fixture();
    const { N, store } = f;
    const O = upgraded ? device(current, 'O', store) : f.O;
    if (upgraded) await O.sync();
    await O.edit(deletion === 'O' ? null : { title: 'old' }, independent ? 'other' : 'target');
    await N.edit(deletion === 'N' ? null : { duration: 90 });
    // All writers finish their last preflight before any upload reaches the file.
    const gates = store.gates = Object.fromEntries([...order].map(name =>
        [name, { ready: Promise.withResolvers(), release: Promise.withResolvers() }]));
    const jobs = { O: O.sync(), N: N.sync(), M: mcp(store, deletion === 'M', create) };
    await Promise.all([...order].map(name => Promise.race([gates[name].ready.promise,
        jobs[name].then(result => assert.fail(name + ' did not upload: ' + result.status))])));
    for (const name of order) {
        gates[name].release.resolve();
        const result = await jobs[name];
        assert.equal(result.status, name === 'M' ? 'ok' : 'synced');
        // If a delete was visible to the newer client before another stale
        // request arrived, it must remember the marker even across a restart.
        if (observe && name === deletion && order.indexOf('N') < order.indexOf(name)) {
            assert.equal((await N.sync()).status, 'synced');
        }
    }
    store.gates = null;
    const head = store.read();
    const before = head.entities[key]?.record;
    const overwritten = deletion ? !head.tombstones[key] : before.duration !== 90;
    for (let cycle = 0; cycle < 3; cycle++) {
        const result = await N.sync();
        assert.ok(['up_to_date', 'synced'].includes(result.status), result.status);
        const otherResult = await O.sync();
        if (upgraded) assert.ok(['up_to_date', 'synced'].includes(otherResult.status));
    }
    const rev = store.rev;
    assert.equal((await N.sync()).status, 'up_to_date');
    assert.equal(store.rev, rev);
    const doc = store.read(), row = doc.entities[key]?.record;
    assert.ok(!row !== !doc.tombstones[key]);
    assert.deepEqual(await N.db.db.tasks.get('target'), row);
    if (upgraded) assert.deepEqual(await O.db.db.tasks.get('target'), row);
    assert.equal(N.settings.google_sync_conflicts?.length || 0, 0);
    assert.equal(doc.entities['plans:1'].record.name, 'Synthetic');
    assert.doesNotMatch(store.bytes.toString(), /base_record|google_sync_recovery|upload_ancestor/);
    const missingCreate = create && !doc.entities['tasks:' + (await jobs.M).task_id];
    const missingMcp = !create && !deletion && row?.notes !== 'mcp';
    const expected = create ? (missingCreate ? 'missing' : 'intact')
        : deletion === 'M' ? (row ? 'reappeared' : 'intact')
        : !row ? 'deleted' : row.notes === 'mcp' ? 'intact' : 'reverted';
    const counts = await store.scan();
    assert.deepEqual(counts, { [expected]: 1 }, order + ' ' + deletion + ' ' + JSON.stringify(counts));
    if (!observe) {
        const scenario = create ? 'create' : !deletion ? 'update' : deletion === 'M' ? 'delete' : 'external delete vs update';
        const results = outcomes[scenario] ??= {};
        results[expected] = (results[expected] ?? 0) + 1;
    }
    return {
        overwritten, resurrected: !!deletion && !!row, missingNew: !deletion && row?.duration !== 90,
        missingOld: !deletion && (independent ? doc.entities['tasks:other'].record : row)?.title !== 'old',
        missingMcp, missingCreate, detected: !!(counts.missing || counts.reverted || counts.reappeared),
        oldBlocked: (O.settings.google_sync_conflicts?.length || 0) > 0
    };
}

async function observedCases() {
    for (const source of ['O', 'M']) {
        const other = source === 'O' ? 'M' : 'O';
        const result = await race('N' + source + other, source, false, true);
        assert.equal(result.resurrected, false, 'lost observed tombstone: ' + source);
    }

    // A later intentional change back to the original value must not be undone.
    for (const actor of ['O', 'N']) {
        const { O, N, store } = await fixture();
        const next = actor === 'O' ? O : device(current, 'N2', store);
        await N.edit({ duration: 90 });
        await N.sync();
        await next.sync();
        await next.edit({ duration: 45 });
        await next.sync();
        await N.sync();
        assert.equal((await N.db.db.tasks.get('target')).duration, 45);
        assert.equal(store.read().entities[key].record.duration, 45);
    }

    // An edit received after a real cloud delete cannot re-create that ID.
    const { N, store } = await fixture();
    await N.edit({ duration: 70 });
    await mcp(store, true);
    await N.sync();
    assert.ok(!store.read().entities[key] && store.read().tombstones[key]);
    assert.ok(N.settings.google_sync_recovery.some(entry => entry.record.duration === 70));
    assert.equal((await N.sync()).status, 'up_to_date');

    // A different task can regress between upload and read-back even while
    // the task just uploaded is still present and fully confirmed.
    const f = await fixture();
    const prior = f.store.read().entities[key];
    await mcp(f.store, true);
    await f.N.sync();
    await f.N.edit({ duration: 95 }, 'other');
    const send = f.N.drive.uploadJsonFile;
    f.N.drive.uploadJsonFile = async (...args) => {
        const result = await send(...args);
        const head = f.store.read();
        delete head.tombstones[key];
        head.entities[key] = prior;
        f.store.bytes = Buffer.from(JSON.stringify(head));
        return result;
    };
    assert.equal((await f.N.sync()).status, 'pending_retry');
    assert.equal(f.N.settings.google_sync_meta['tasks:other'].dirty, false);
    f.N.drive.uploadJsonFile = send;
    await f.N.sync();
    assert.ok(f.store.read().tombstones[key] && !f.store.read().entities[key]);
    assert.equal(f.store.read().entities['tasks:other'].record.duration, 95);
    assert.equal((await f.N.sync()).status, 'up_to_date');
}

async function stress() {
    const { N, O, store } = await fixture();
    const initialDrive = N.drive.uploadJsonFile;
    for (let i = 0; i < 100; i++) {
        await N.edit({ duration: 60 + i });
        const previous = store.bytes;
        const first = await N.sync();
        assert.equal(first.status, 'synced');
        // A stale writer arrives after confirmation, editing the same row or
        // another one. It cannot see the duration just confirmed by N.
        store.bytes = previous;
        await O.sync();
        await O.edit({ title: 'old-' + i }, i % 2 ? 'other' : 'target');
        await O.sync();
        assert.equal((await N.sync()).status, 'synced');
        const doc = store.read();
        assert.equal(doc.entities[key].record.duration, 60 + i);
        assert.equal(doc.entities[i % 2 ? 'tasks:other' : key].record.title, 'old-' + i);
        assert.equal((await N.sync()).status, 'up_to_date');
        await O.sync();
    }
    // Losing the body before read-back must not result in a false success.
    const saved = store.bytes;
    await N.edit({ duration: 210 });
    N.drive.uploadJsonFile = async (...args) => {
        const result = await initialDrive(...args);
        store.bytes = saved;
        return result;
    };
    await assert.rejects(N.sync(), { code: 'google_write_unconfirmed' });
    assert.equal(N.settings.google_sync_meta[key].dirty, true);
    N.drive.uploadJsonFile = initialDrive;
    await N.sync();
    assert.equal(store.read().entities[key].record.duration, 210);
}

(async () => {
    if (process.argv.includes('--controlled') || process.argv.includes('--release-gate')) {
        await withGateway(coordinationProbes);
        if (!process.argv.includes('--release-gate')) return;
    } else if (process.argv.includes('--coordination')) {
        await coordinationProbes();
        if (!process.argv.includes('--release-gate')) return;
    }
    await branchProbes();
    if (process.argv.includes('--branch-probes-only') && !process.argv.includes('--release-gate')) return;
    await observedCases();
    await stress();
    console.log('PASS observed deletes, intentional reversions, 100 late overwrites and pre-ack rollback');
    const totals = {};
    for (const mode of ['same', 'independent', 'delete-N', 'delete-O', 'delete-M']) {
        const counts = totals[mode] = { runs: 0 };
        for (const order of orders) {
            const result = await race(order, mode.split('-')[1], mode === 'independent');
            counts.runs++;
            for (const [key, lost] of Object.entries(result)) counts[key] = (counts[key] || 0) + Number(lost);
        }
    }
    console.table(totals);
    assert.equal(totals['delete-N'].resurrected, 0);
    assert.equal(totals.same.missingNew + totals.independent.missingNew, 0);
    let mcpReversions = 0;
    for (const order of orders) {
        for (const deletion of [undefined, 'O', 'N', 'M']) {
            const result = await race(order, deletion, false, false, true);
            assert.ok(!result.oldBlocked && !result.missingNew && !result.missingOld);
            if (deletion !== 'M') assert.equal(result.resurrected, false);
            if (result.resurrected || result.missingMcp) mcpReversions++;
        }
    }
    console.log('Two upgraded devices + MCP: 24 interleavings, lost MCP changes:', mcpReversions);
    let missingCreates = 0;
    for (const upgraded of [false, true]) {
        for (const order of orders) {
            const result = await race(order, undefined, false, false, upgraded, true);
            if (result.missingCreate) missingCreates++;
        }
    }
    console.log('12 concurrent creates, missing and detected:', missingCreates);
    console.table(outcomes);
    const unsafe = Object.values(totals).reduce((count, row) =>
        count + row.resurrected + row.missingOld + row.missingMcp + row.oldBlocked, 0);
    if (unsafe || mcpReversions || missingCreates) {
        console.warn('BLOCKED: unobserved writes can still be overwritten by v1 clients.');
        if (process.argv.includes('--release-gate')) process.exitCode = 1;
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
