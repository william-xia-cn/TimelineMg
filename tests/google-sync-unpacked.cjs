const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Optional browser acceptance test; Playwright is not required by npm test.
const { chromium } = require(process.env.TIMEWHERE_PLAYWRIGHT_MODULE || 'playwright');
const chrome = process.env.TIMEWHERE_CHROMIUM || chromium.executablePath();
const extension = path.resolve(__dirname, '..', 'extension');
const tempRoot = fs.realpathSync(os.tmpdir());
const cadence = 30 * 1000;
const initialTitle = 'Synthetic sync acceptance task';
const editedTitle = 'Synthetic sync acceptance task (edited)';

(async () => {
    const profile = fs.mkdtempSync(path.join(tempRoot, 'timewhere-unpacked-sync-'));
    let context;
    try {
        context = await chromium.launchPersistentContext(profile, {
            executablePath: chrome,
            headless: true,
            offline: true,
            args: ['--no-first-run', '--disable-background-networking', '--disable-component-update',
                '--disable-sync', '--disable-default-apps', '--host-resolver-rules=MAP * ~NOTFOUND',
                '--disable-extensions-except=' + extension, '--load-extension=' + extension],
        });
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
        // Synchronize page and worker clocks before measuring actual elapsed time.
        await syncPage.clock.setSystemTime(new Date());
        await planner.close();
        const a = syncPage, b = await context.newPage();
        b.on('pageerror', error => errors.push(error.message));
        await a.evaluate(() => TimeWhereGoogleSync.saveGoogleSyncState(TimeWhereDB, {
            last_run_at: new Date().toISOString()
        }));
        await b.goto(plannerUrl, { waitUntil: 'domcontentloaded' });
        await b.evaluate(async () => {
            const api = TimeWhereGoogleSync;
            const head = await api.buildLocalSyncDocument(TimeWhereDB, { device_id: 'synthetic-cloud' });
            api.createDefaultDriveClient = () => ({ async downloadJsonFile() { return structuredClone(head); } });
        });
        await b.waitForFunction(async () => {
            const state = await TimeWhereChromeSyncService.getStatus();
            return state.started && !state.running && !state.queued;
        });
        await a.evaluate(() => TimeWhereGoogleSync.saveGoogleSyncState(TimeWhereDB, {
            last_run_at: new Date(Date.now() - 31000).toISOString()
        }));
        const ticks = await Promise.all([a, b].map(page => page.evaluate(() =>
            TimeWhereChromeSyncService.requestRun({ reason: 'interval' }))));
        assert.equal(ticks.filter(tick => tick.reason === 'already_checked').length, 1);
        assert.equal(ticks.filter(tick => tick.status === 'up_to_date').length, 1);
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
        assert.deepEqual(errors, []);
        assert.deepEqual(externalRequests, []);
        console.log(JSON.stringify({
            backgroundMinutes: 3, closedPageWriteMs: checks[0].time - editTime, workerReads: checks.length,
            result: 'PASS', cadence_ms: cadence, clock: 'virtual',
            startupRuns: startedRuns, intervalRuns: 6, plannerRefreshes: 3, idleIntervals: 3, tombstonesRetained: true,
            syntheticUploads: 0, externalRequests: 0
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
