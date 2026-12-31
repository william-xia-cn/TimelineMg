const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Optional browser acceptance test; Playwright is not required by npm test.
const { chromium } = require(process.env.TIMEWHERE_PLAYWRIGHT_MODULE || 'playwright');
const chrome = process.env.TIMEWHERE_CHROMIUM || chromium.executablePath();
const extension = process.env.TIMEWHERE_UNPACKED || path.resolve(__dirname, '..', 'extension');
const tempRoot = fs.realpathSync(os.tmpdir());
const cadence = 30 * 1000;
const initialTitle = 'Synthetic sync acceptance task';
const editedTitle = 'Synthetic sync acceptance task (edited)';
const mergeOnly = process.argv.includes('--merge-only');
const packaged = process.argv.includes('--gateway-package');
const controlled = packaged || process.argv.includes('--controlled');
const lab = packaged && fs.readFileSync(path.join(extension, 'shared/js/google-sync.js'), 'utf8')
    .match(/const ISOLATED_SYNC_ID = '([a-f0-9]{32})'/)?.[1];
const origin = lab ? 'https://timewhere-sync-041-541406150907.asia-east1.run.app' :
    packaged ? 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app' : 'https://synthetic.invalid';

(async () => {
    const profile = fs.mkdtempSync(path.join(tempRoot, 'timewhere-unpacked-sync-'));
    let context;
    try {
        let candidate = extension;
        if (packaged) {
            const manifest = JSON.parse(fs.readFileSync(path.join(candidate, 'manifest.json'), 'utf8'));
            assert.equal(manifest.name, lab ? 'TimeWhere - Gateway Isolated' : 'TimeWhere - Gateway Test');
            assert.deepEqual(manifest.host_permissions.filter(host => host.endsWith('/sync/v1/*')), [origin + '/sync/v1/*']);
        } else if (controlled) {
            candidate = path.join(profile, 'candidate');
            fs.cpSync(extension, candidate, { recursive: true });
            const file = path.join(candidate, 'manifest.json');
            const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
            assert.ok(!manifest.host_permissions.some(host => host.endsWith('/sync/v1/*')));
            manifest.host_permissions.push(origin + '/sync/v1/*');
            fs.writeFileSync(file, JSON.stringify(manifest));
        }
        context = await chromium.launchPersistentContext(profile, {
            timeout: 120000,
            executablePath: chrome,
            headless: true,
            offline: true,
            args: ['--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-gpu',
                '--disable-sync', '--disable-default-apps', '--host-resolver-rules=MAP * ~NOTFOUND',
                '--disable-extensions-except=' + candidate, '--load-extension=' + candidate],
        });
        context.setDefaultNavigationTimeout(180000);
        const externalRequests = [];
        const errors = [];
        await context.route(/^https?:/, route => {
            externalRequests.push(route.request().resourceType());
            return route.abort();
        });
        const worker = context.serviceWorkers()[0] ||
            await context.waitForEvent('serviceworker', { timeout: 60000 });
        assert.equal(await worker.evaluate(async () => {
            const alarm = await chrome.alarms.get(TimeWhereSyncRuntimeService.CHROME_ALARM);
            return alarm?.periodInMinutes;
        }), 3);
        const plannerUrl = 'chrome-extension://' + new URL(worker.url()).host + '/pages/tasks/tasks.html';
        async function verifyPlanner() {
        const planner = await context.newPage();
        const syncPage = await context.newPage();
        for (const page of [planner, syncPage]) {
            page.on('pageerror', error => errors.push(error.message));
        }
        await planner.addInitScript(() => {
            const idle = () => ({ status: 'idle' });
            globalThis.TimeWhereChromeSyncService = {
                start: idle, getStatus: async () => idle(),
                async requestRun() { globalThis.plannerReady = true; return idle(); },
            };
        });
        await planner.goto(plannerUrl, { waitUntil: 'domcontentloaded' });
        await planner.waitForFunction(() => globalThis.plannerReady);
        await planner.evaluate(() => {
            globalThis.refreshes = 0;
            const refresh = TaskApp.refresh.bind(TaskApp);
            TaskApp.refresh = async () => { globalThis.refreshes++; return refresh(); };
        });
        const baseTime = new Date('2026-12-19T00:00:00Z');
        await syncPage.clock.install({ time: new Date(+baseTime - 120000) });
        await syncPage.clock.pauseAt(new Date(+baseTime + 100));
        await syncPage.goto(plannerUrl, { waitUntil: 'domcontentloaded' });
        for (let i = 0; i < 200; i++) {
            if (await syncPage.evaluate(async () => Boolean((await TimeWhereChromeSyncService.getStatus()).last_completed_at))) break;
            if (i === 199) throw Error('Planner initial idle check did not finish');
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        const actualCadence = await syncPage.evaluate(async () => {
            const api = TimeWhereGoogleSync;
            const db = TimeWhereDB;
            const id = 'synthetic-hornburg-task';
            const key = 'tasks:' + id;
            const plan = (await db.getPlans())[0];
            const head = await api.buildLocalSyncDocument(db, { device_id: 'synthetic-cloud' });
            let downloads = 0;
            let uploads = 0;
            let lastHash;
            const stamp = () => {
                head.cloud_updated_at = new Date().toISOString();
                head.manifest.entity_count = Object.keys(head.entities).length;
                head.manifest.tombstone_count = Object.keys(head.tombstones).length;
            };
            globalThis.syntheticDrive = {
                client: {
                    async downloadJsonFile() { downloads++; return structuredClone(head); },
                    async uploadJsonFile() { uploads++; throw Error('Unexpected write to synthetic Drive'); },
                },
                publish(title) {
                    const record = { id, title, plan_id: plan.id, progress: 'not_started', source: 'manual' };
                    lastHash = api.hashValue(record);
                    head.entities[key] = { key, id, table: 'tasks', record, hash: lastHash, last_synced_hash: lastHash, dirty: false };
                    stamp();
                },
                delete() {
                    delete head.entities[key];
                    head.tombstones[key] = { id, table: 'tasks', deleted_at: new Date().toISOString(), last_synced_hash: lastHash };
                    stamp();
                },
                async inspect() {
                    return {
                        downloads, uploads,
                        localMarker: (await api.readSyncTombstones(db))[key] || null,
                        cloudMarker: head.tombstones[key] || null,
                        history: (await api.getGoogleSyncHistory(db)).map(({ status, trigger }) => ({ status, trigger })),
                    };
                }
            };
            api.createDefaultDriveClient = () => syntheticDrive.client;
            await api.clearGoogleSyncHistory(db);
            await api.saveGoogleSyncState(db, { status: 'connected' });
            return TimeWhereSyncRuntimeService.CHROME_FOREGROUND_MS;
        });
        assert.equal(actualCadence, cadence);
        const inspect = () => syncPage.evaluate(() => syntheticDrive.inspect());
        async function atNextRun(expectedHistoryCount, trigger, status, advance) {
            await syncPage.clock.fastForward(advance);
            const deadline = Date.now() + 8000;
            let snapshot;
            do {
                snapshot = await inspect();
                if (snapshot.history.length >= expectedHistoryCount) break;
                await new Promise(resolve => setTimeout(resolve, 25));
            } while (Date.now() < deadline);
            assert.equal(snapshot.history.length, expectedHistoryCount, JSON.stringify(snapshot));
            assert.deepEqual(snapshot.history[0], { trigger, status }, JSON.stringify(snapshot));
            return snapshot;
        }
        const baseline = await atNextRun(1, 'page_startup', 'up_to_date', 1000);
        const startedRuns = baseline.history.length;
        const untilInterval = await syncPage.evaluate(async () =>
            new Date((await TimeWhereChromeSyncService.getStatus()).service_started_at).getTime() +
            TimeWhereSyncRuntimeService.CHROME_FOREGROUND_MS - Date.now());
        assert.ok(untilInterval <= cadence && untilInterval > cadence - 1000);
        await syncPage.evaluate(title => syntheticDrive.publish(title), initialTitle);
        await syncPage.clock.fastForward(untilInterval - 1);
        assert.equal((await inspect()).downloads, baseline.downloads, 'no download before the interval');
        await atNextRun(startedRuns + 1, 'interval', 'synced', 1);
        await planner.getByText(initialTitle, { exact: true }).waitFor({ state: 'visible', timeout: 8000 });

        await syncPage.evaluate(title => syntheticDrive.publish(title), editedTitle);
        await atNextRun(startedRuns + 2, 'interval', 'synced', cadence);
        await planner.getByText(editedTitle, { exact: true }).waitFor({ state: 'visible', timeout: 8000 });
        assert.equal(await planner.getByText(initialTitle, { exact: true }).count(), 0);

        await syncPage.evaluate(() => syntheticDrive.delete());
        const deleted = await atNextRun(startedRuns + 3, 'interval', 'synced', cadence);
        await planner.getByText(editedTitle, { exact: true }).waitFor({ state: 'hidden', timeout: 8000 });
        assert.ok(deleted.localMarker && deleted.cloudMarker);
        assert.equal(deleted.localMarker.deleted_at, deleted.cloudMarker.deleted_at);
        assert.equal(deleted.localMarker.last_synced_hash, deleted.cloudMarker.last_synced_hash);

        for (let i = 4; i <= 6; i++) {
            const idle = await atNextRun(startedRuns + i, 'interval', 'up_to_date', cadence);
            assert.equal(idle.downloads, baseline.downloads + i);
            assert.equal(idle.uploads, 0);
            assert.deepEqual(idle.localMarker, deleted.localMarker);
            assert.deepEqual(idle.cloudMarker, deleted.cloudMarker);
        }
        assert.equal(await planner.evaluate(() => refreshes), 3);
        // Coincident return-to-page triggers share the same lock and the same persisted check.
        await syncPage.clock.fastForward(12000);
        const beforeFocus = (await inspect()).downloads;
        await syncPage.evaluate(() => {
            document.dispatchEvent(new Event('visibilitychange'));
            window.dispatchEvent(new Event('focus'));
        });
        await atNextRun(startedRuns + 7, 'visibility_visible', 'up_to_date', 1);
        assert.equal((await inspect()).downloads, beforeFocus + 1);
        // Playwright's clock is shared by every tab in this context.
        await syncPage.clock.resume();
        // Resume keeps the simulated date. Device signatures need wall time.
        await syncPage.clock.setSystemTime(new Date());
        await syncPage.close();
        await planner.close();
        return { cadence_ms: cadence, clock: 'virtual', startupRuns: startedRuns, intervalRuns: 6,
            plannerRefreshes: 3, idleIntervals: 3, tombstonesRetained: true, idleUploads: 0 };
        }
        const plannerChecks = mergeOnly ? { planner: 'not run' } : await verifyPlanner();
        const settingsUrl = plannerUrl.replace('tasks/tasks.html', 'settings/settings.html');
        let active = 0, peak = 0, reads = 0, uploads = 0, remote;
        const changes = [];
        const seed = await context.newPage();
        await seed.addInitScript(() => {
            const idle = async () => ({ status: 'idle' });
            globalThis.TimeWhereChromeSyncService = {
                start: idle, getStatus: idle,
                async requestRun() { globalThis.settingsReady = true; return idle(); }
            };
        });
        await seed.goto(settingsUrl, { waitUntil: 'domcontentloaded' });
        await seed.waitForFunction(() => globalThis.settingsReady);
        remote = await seed.evaluate(async () => {
            await TimeWhereGoogleSync.saveGoogleSyncState(TimeWhereDB, { status: 'not_configured' });
            return TimeWhereGoogleSync.buildLocalSyncDocument(TimeWhereDB);
        });
        if (lab) {
            remote.lab = lab;
            const protectedReads = await seed.evaluate(async () => {
                let requests = 0;
                const api = TimeWhereGoogleSync;
                const client = api.createDriveAppDataClient({
                    authAdapter: { getToken: async () => ({ token: 'fixture' }) },
                    fetchImpl: async () => { requests++; return Response.json({ files: [] }); }
                });
                const result = [];
                for (const file of [api.SYNC_FILE_NAME, api.SNAPSHOT_FILE_NAME, api.MANIFEST_FILE_NAME]) {
                    try { await client.downloadJsonFile(file); } catch (e) { result.push(e.code); }
                }
                return [requests, ...result];
            });
            assert.deepEqual(protectedReads, [1, 'isolated_file_missing', 'isolated_sync_only', 'isolated_sync_only']);
        }
        let gateway, enrollment;
        if (controlled) {
            const build = process.env.TIMEWHERE_MCP_TEST_BUILD || path.resolve(__dirname, '../services/cloud-mcp/build');
            const { ChromeSync } = require(path.join(build, 'src/chrome-sync.js'));
            const { FirestoreWriteJournal } = require(path.join(build, 'src/write-journal.js'));
            const { firestoreDouble } = require(path.join(build, 'test/firestore-double.js'));
            const { CODEX_CLIENT, pilotSubject } = require(path.join(build, 'src/issuer.js'));
            const { createHash } = require('node:crypto');
            const subject = pilotSubject('fixture');
            const id = 'pilot-a', fileId = 'fixture', bytes = () => Buffer.from(JSON.stringify(remote));
            enrollment = await seed.evaluate(() => TimeWhereGoogleSync.prepareSyncDevice());
            assert.deepEqual(Object.keys(enrollment).sort(), ['device', 'extension', 'publicKey']);
            gateway = new ChromeSync({
                grants: new Map([[id, { fileId, subject }]]), journal: new FirestoreWriteJournal(firestoreDouble().db),
                vault: { decrypt: async () => 'fake' },
                store: { getSpace: async () => ({ id, ownerSubject: subject, generation: 1, googleSubject: 'fixture',
                    grants: [{ subject, clientId: CODEX_CLIENT, scopes: ['tasks.read'] }],
                    binding: { fileId, googleSubject: 'fixture', encryptedRefreshToken: 'fake' } }) },
                google: { refresh: async () => 'fake', findSyncFile: async () => ({ id: fileId }), downloadSyncFile: async () => bytes(),
                    syncFileContent: async () => ({ revision: String(uploads), checksum: createHash('md5').update(bytes()).digest('hex') }),
                    replaceBoundSyncFile: async (_, __, data) => { uploads++; remote = JSON.parse(data); } }
            }, [{ ...enrollment, space: id, generation: 1 }], origin);
        }
        await seed.close();
        const a = context.pages()[0] || await context.newPage(), b = await context.newPage();
        async function waitForState(page, predicate) {
            for (let i = 0; i < 300; i++) {
                if (await page.evaluate(predicate)) return;
                await new Promise(resolve => setTimeout(resolve, 40));
            }
            throw Error('Timed out waiting for the sync runtime to settle');
        }
        for (const page of [a, b]) {
            page.on('pageerror', error => errors.push(error.message));
            await page.exposeFunction('driveRequest', async (url, method, body) => {
                active++;
                peak = Math.max(peak, active);
                try {
                    await new Promise(resolve => setTimeout(resolve, 15));
                    if (method === 'PATCH') {
                        assert.ok(!controlled, 'controlled Chrome must never PATCH Drive');
                        uploads++;
                        const incoming = JSON.parse(body);
                        changes.push(Object.keys(incoming.entities).filter(k => remote.entities[k]?.hash !== incoming.entities[k].hash));
                        remote = incoming;
                        return { id: 'fixture' };
                    }
                    if (method === 'POST' && controlled) {
                        assert.equal(url, origin + '/sync/v1/commit');
                        const request = JSON.parse(body);
                        if (lab) {
                            const proof = require('node:crypto').createHmac('sha256', 's'.repeat(43))
                                .update(JSON.stringify([lab, request.key, request.signature])).digest('base64url');
                            assert.deepEqual(request.pairing, { publicKey: enrollment.publicKey, proof });
                            assert.ok(!body.includes('s'.repeat(43)));
                            delete request.pairing;
                        }
                        assert.ok(Math.abs(Date.now() - request.time) < 120000);
                        return await gateway.submit('chrome-extension://' + new URL(worker.url()).host, request);
                    }
                    assert.equal(method, 'GET');
                    reads++;
                    if (lab && !url.includes('alt=media')) {
                        const name = 'timewhere-041-isolated-' + lab + '.json';
                        assert.equal(new URL(url).searchParams.get('q'),
                            "name='" + name + "' and 'appDataFolder' in parents and trashed=false");
                        return { files: [{ id: 'fixture', name, appProperties: { tw041: lab, tw041Pair: 's'.repeat(43) } }] };
                    }
                    return url.includes('alt=media') ? remote : { files: [{ id: 'fixture' }] };
                } finally { active--; }
            });
            await page.addInitScript(gatewayOrigin => {
                globalThis.probe = { owner: 'fixture', interactive: 0, evicted: 0, expired: false, denied: false };
                chrome.identity.getAuthToken = ({ interactive, account }, done) => {
                    if (account?.id !== 'fixture') throw Error('Token request missing original owner');
                    if (interactive) { probe.interactive++; probe.denied = false; }
                    done(probe.denied ? null : 'synthetic');
                };
                chrome.identity.getProfileUserInfo = (_, done) => done({ id: probe.owner, email: 'test@example.invalid' });
                chrome.identity.clearAllCachedAuthTokens = done => done();
                chrome.identity.removeCachedAuthToken = (_, done) => { probe.evicted++; probe.expired = false; done(); };
                globalThis.fetch = async (url, options) => {
                    if (String(url) === gatewayOrigin + '/sync/v1/commit' && !options.headers.Authorization) {
                        return Response.json(await driveRequest(String(url), options.method, options.body));
                    }
                    if (!String(url).startsWith('https://www.googleapis.com/')) throw Error('Unexpected fetch');
                    if (probe.expired) return Response.json({}, { status: 401 });
                    return Response.json(await driveRequest(String(url), options.method || 'GET', options.body));
                };
            }, origin);
            await page.goto(settingsUrl, { waitUntil: 'domcontentloaded' });
            await waitForState(page, async () => {
                const s = await TimeWhereChromeSyncService.getStatus();
                return s.started && s.last_completed_at && !s.running && !s.queued;
            });
            assert.equal(await page.evaluate(() => chrome.runtime.getManifest().version), '0.4.1');
            if (controlled) assert.deepEqual(await page.evaluate(() => TimeWhereGoogleSync.prepareSyncDevice()), enrollment);
        }
        const connect = a.locator('#connectGoogleSyncBtn');
        const disconnect = a.locator('#disconnectGoogleSyncBtn');
        const settle = page => waitForState(page, async () => {
            const s = await TimeWhereChromeSyncService.getStatus();
            const locks = await navigator.locks.query();
            return !googleSyncInProgress && !s.running && !s.pending && !s.queued &&
                ![...locks.held, ...locks.pending].some(lock => lock.name === 'timewhere-google-sync-v1');
        });
        await connect.click();
        await disconnect.waitFor({ state: 'visible' });
        await settle(a);
        await a.evaluate(() => TimeWhereGoogleSync.saveGoogleSyncState(TimeWhereDB, {
            last_run_at: new Date(Date.now() - 31000).toISOString()
        }));
        const ticks = await Promise.all([a, b].map(page => page.evaluate(() =>
            TimeWhereChromeSyncService.requestRun({ reason: 'interval' }))));
        assert.equal(ticks.filter(tick => tick.reason === 'already_checked').length, 1);
        assert.equal(ticks.filter(tick => tick.status === 'up_to_date').length, 1);
        await settle(a);
        await settle(b);
        assert.match(await a.locator('#googleSyncAutoStatus').innerText(), /前台每 30 秒，后台每 3 分钟/);
        assert.match(await b.locator('.google-sync-history-time').first().textContent(), /\d\d:\d\d:\d\d$/);
        await a.evaluate(() => { probe.expired = true; });
        const sync = page => page.evaluate(async () => {
            const result = await TimeWhereChromeSyncService.requestRun({ reason: 'manual_sync', force: true });
            if (result.status === 'queued' || result.status === 'backoff') {
                throw Error(JSON.stringify({ result, status: await TimeWhereChromeSyncService.getStatus() }));
            }
            return result;
        });
        const parallel = await Promise.all([sync(a), sync(b)]);
        await settle(b);
        await settle(a);
        assert.equal(peak, 1);
        assert.equal(await a.evaluate(() => probe.evicted), 1);
        assert.equal(await a.evaluate(() => probe.interactive), 1);
        await a.evaluate(() => { probe.denied = true; });
        const denied = await sync(a);
        assert.equal(denied.reason, 'google_reconnect_required', JSON.stringify({ parallel, denied }));
        await connect.waitFor({ state: 'visible' });
        assert.match(await connect.innerText(), /重新连接/);
        assert.doesNotMatch(await a.locator('#googleSyncAccountEmail').innerText(), /已连接/);
        await a.evaluate(() => { probe.denied = false; probe.owner = ''; });
        assert.equal((await sync(a)).reason, 'google_profile_sign_in_required');
        await a.evaluate(() => { probe.owner = 'fixture'; });
        assert.equal((await sync(a)).status, 'up_to_date');
        assert.equal(await a.evaluate(() => probe.interactive), 1);
        await a.evaluate(() => { probe.denied = true; });
        assert.equal((await sync(a)).reason, 'google_reconnect_required');
        await connect.waitFor({ state: 'visible' });
        if (process.env.TIMEWHERE_SYNC_PREVIEW) {
            await a.locator('#googleSyncSection').screenshot({ path: process.env.TIMEWHERE_SYNC_PREVIEW });
        }
        await connect.click();
        await settle(a);
        await a.evaluate(async () => {
            await TimeWhereGoogleSync.saveGoogleSyncConflicts(TimeWhereDB, [{
                key: 'tasks:deferred', table: 'tasks', id: 'deferred', conflict_type: 'local_update_vs_remote_update',
                local: { record: { id: 'deferred', duration: 101 } }
            }]);
            probe.denied = true;
        });
        assert.equal((await sync(a)).reason, 'google_reconnect_required');
        assert.equal(await a.evaluate(async () => (await TimeWhereDB.getSetting('google_sync_conflicts')).length), 1);
        assert.equal(await a.locator('#processGoogleConflictsBtn,.google-sync-conflict-row').count(), 0);
        await connect.click();
        await settle(a);
        assert.equal((await sync(a)).status, 'up_to_date');
        assert.equal(await a.evaluate(async () => (await TimeWhereDB.getSetting('google_sync_conflicts')).length), 0);
        assert.ok(await a.evaluate(async () => (await TimeWhereDB.getSetting('google_sync_recovery')).some(x => x.record.duration === 101)));
        assert.equal(await a.evaluate(async () => (await TimeWhereChromeSyncService.getStatus()).paused), false);
        assert.equal(uploads, 0, JSON.stringify(changes));
        await disconnect.click();
        await connect.waitFor({ state: 'visible' });
        await settle(a);
        const before = reads;
        assert.equal((await b.evaluate(() => TimeWhereChromeSyncService.requestRun({ reason: 'network_online', force: true }))).status, 'idle');
        assert.equal(reads, before);
        await a.evaluate(() => { probe.owner = 'other'; });
        await connect.click();
        await settle(a);
        assert.equal(await a.evaluate(async () => (await TimeWhereGoogleSync.getGoogleSyncState(TimeWhereDB)).reason), 'account_mismatch');
        assert.equal(reads, before);
        await a.evaluate(() => { probe.owner = 'fixture'; });
        await connect.click();
        await connect.waitFor({ state: 'hidden' });
        await settle(b);
        await settle(a);
        const edit = await a.evaluate(async () => {
            const db = TimeWhereDB, api = TimeWhereGoogleSync;
            const task = { id: 'offline-edit', title: 'synthetic', duration: 35, plan_id: (await db.getPlans())[0]?.id ?? null };
            await db.db.tasks.put(task);
            await api.markEntityDirty(db, 'tasks', task.id, task).catch(e => { throw Error(e.name + ': ' + e.message); });
            const old = globalThis.fetch;
            globalThis.fetch = async (url, options) => {
                if (options.method === 'PATCH' || options.method === 'POST') await db.updateTask(task.id, { duration: 55 });
                return old(url, options);
            };
            const first = await TimeWhereChromeSyncService.requestRun({ reason: 'manual_sync', force: true });
            if (first.status === 'queued') throw Error(JSON.stringify(await TimeWhereChromeSyncService.getStatus()));
            globalThis.fetch = old;
            const dirty = (await api.readSyncMeta(db))['tasks:offline-edit'].dirty;
            const second = await TimeWhereChromeSyncService.requestRun({ reason: 'manual_sync', force: true });
            if (first.status === 'failed' || second.status === 'failed') throw Error(JSON.stringify([first, second]));
            return [first.status, dirty, second.status, (await db.db.tasks.get(task.id)).duration];
        });
        assert.deepEqual(edit, ['pending_retry', true, 'synced', 55]);
        assert.equal(remote.entities['tasks:offline-edit'].record.duration, 55);
        assert.equal(uploads, 2);
        const row = remote.entities['tasks:offline-edit'];
        row.record.notes = 'remote note';
        row.hash = row.last_synced_hash = await a.evaluate(record => TimeWhereGoogleSync.hashValue(record), row.record);
        await a.evaluate(() => TimeWhereDB.updateTask('offline-edit', { duration: 65 }));
        assert.equal((await sync(a)).status, 'synced');
        const merged = remote.entities['tasks:offline-edit'];
        assert.equal(merged.record.notes, 'remote note');
        assert.equal(merged.record.duration, 65);
        assert.equal(await b.evaluate(async () => (await TimeWhereDB.db.tasks.get('offline-edit')).notes), 'remote note');
        delete remote.entities['tasks:offline-edit'];
        assert.equal((await sync(b)).status, 'pending_retry');
        assert.ok(await b.evaluate(() => TimeWhereDB.db.tasks.get('offline-edit')));
        assert.equal(uploads, 3);
        remote.tombstones['tasks:offline-edit'] = { table: 'tasks', id: 'offline-edit', deleted_at: new Date().toISOString(),
            last_synced_hash: merged.hash };
        await a.evaluate(() => TimeWhereDB.updateTask('offline-edit', { duration: 75 }));
        assert.equal((await sync(a)).status, 'synced');
        assert.equal(await b.evaluate(() => TimeWhereDB.db.tasks.get('offline-edit')), undefined);
        assert.equal((await sync(b)).status, 'up_to_date');
        assert.ok(await a.evaluate(async () => (await TimeWhereDB.getSetting('google_sync_recovery')).some(x => x.record.duration === 75)));
        assert.equal(uploads, 3);
        await a.reload({ waitUntil: 'domcontentloaded' });
        await settle(a);
        assert.equal(await a.locator('#processGoogleConflictsBtn,.google-sync-conflict-row').count(), 0);
        assert.doesNotMatch(await a.locator('#googleSyncSection').innerText(), /处理冲突|有冲突待处理|保留本地|保留云端/);
        assert.deepEqual(errors, []);
        assert.deepEqual(externalRequests, []);
        // Exercise real MV3 message delivery and Web Locks with the network disabled.
        // The extension must not rely on the last editing page staying alive.
        const syncWorker = context.serviceWorkers()[0];
        const workerReady = await syncWorker.evaluate(async () => {
            const db = TimeWhereDB;
            const api = TimeWhereGoogleSync;
            const head = await api.buildLocalSyncDocument(db, { device_id: 'synthetic-background' });
            globalThis.workerChecks = [];
            api.createDefaultDriveClient = () => ({
                async downloadJsonFile() {
                    const locks = await navigator.locks.query();
                    workerChecks.push({ time: Date.now(), locked: locks.held.some(l => l.name === 'timewhere-google-sync-v1') });
                    return structuredClone(head);
                },
                async uploadJsonFile() { throw Error('unexpected write'); }
            });
            const dbInfo = (await indexedDB.databases()).find(x => x.name === 'TimeWhere');
            return dbInfo.version === db.db.verno * 10;
        });
        assert.equal(workerReady, true);
        await a.evaluate(() => TimeWhereGoogleSync.schedulePageAutoSync(TimeWhereDB));
        await new Promise(resolve => setTimeout(resolve, 800));
        const editTime = await b.evaluate(() => {
            TimeWhereGoogleSync.schedulePageAutoSync(TimeWhereDB);
            return Date.now();
        });
        await a.close();
        await b.close();
        await new Promise(resolve => setTimeout(resolve, 4200));
        const checks = await syncWorker.evaluate(() => workerChecks);
        assert.equal(checks.length, 1);
        assert.equal(checks[0].locked, true);
        assert.ok(checks[0].time - editTime >= 2990);
        console.log(JSON.stringify({
            backgroundMinutes: 3, closedPageWriteMs: checks[0].time - editTime, workerReads: checks.length,
            result: 'PASS', controlled, packaged, ...plannerChecks, externalRequests: 0, peakConcurrentRequests: peak,
            silentRecovery: true, profileSignInRecovery: true, reconnect: true, legacyReconciled: true,
            fieldMerge: true, missingProtected: true, deleteProtected: true, manualConflictUI: false,
            wrongOwnerBlocked: true, syntheticUploads: uploads, edit
        }, null, 2));
    } finally {
        try {
            await context?.close();
        } finally {
            const resolvedProfile = fs.realpathSync(profile);
            assert.equal(path.dirname(resolvedProfile), tempRoot);
            assert.match(path.basename(resolvedProfile), /^timewhere-unpacked-sync-/);
            fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 3 });
        }
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
