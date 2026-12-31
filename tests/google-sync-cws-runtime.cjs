// 只读取打包测试临时解压的 ZIP。禁用网络，所有身份、Drive 和网关响应均为替身。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require(process.env.TIMEWHERE_PLAYWRIGHT_MODULE || 'playwright');
const candidate = fs.realpathSync(process.argv[2]);
const root = path.dirname(candidate);
assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
assert.match(path.basename(root), /^tw-cws-[a-z0-9]{8}\.[a-z0-9]{3}$/i);
assert.equal(path.basename(candidate), 'runtime');

(async () => {
    // Windows 沙箱的临时根路径较长，给 Chromium 的 IndexedDB 文件名留出空间。
    const context = await chromium.launchPersistentContext(path.join(root, 'p'), {
        executablePath: process.env.TIMEWHERE_CHROMIUM || chromium.executablePath(),
        headless: true, offline: true, timeout: 120000,
        args: ['--no-first-run', '--disable-background-networking', '--disable-component-update',
            '--disable-sync', '--disable-default-apps', '--host-resolver-rules=MAP * ~NOTFOUND',
            '--disable-extensions-except=' + candidate, '--load-extension=' + candidate]
    });
    try {
        const requests = [];
        await context.route(/^https?:/, route => { requests.push(route.request().method()); return route.abort(); });
        const worker = context.serviceWorkers()[0] ||
            await context.waitForEvent('serviceworker', { timeout: 60000 });
        const page = await context.newPage();
        await page.addInitScript(() => {
            globalThis.unexpectedAuth = 0;
            // 不允许测试中任何代码调用真实身份接口。
            chrome.identity.getAuthToken = () => { unexpectedAuth++; throw Error('unexpected identity request'); };
            chrome.identity.getProfileUserInfo = (_, done) => done({ id: 'fixture' });
        });
        await page.goto('chrome-extension://' + new URL(worker.url()).host + '/pages/settings/settings.html',
            { waitUntil: 'domcontentloaded', timeout: 120000 });
        await page.waitForFunction(async () => {
            if (document.body.innerText.includes('设置页初始化失败')) return true;
            const state = await TimeWhereChromeSyncService.getStatus();
            return state.started && state.last_completed_at && !state.running && !state.queued;
        });
        const result = await page.evaluate(async () => {
            if (document.body.innerText.includes('设置页初始化失败')) throw Error('Settings setup failed');
            // Only the fixture runtimes below may schedule work against this synthetic DB.
            TimeWhereChromeSyncService.stop();
            const db = TimeWhereDB, api = TimeWhereGoogleSync;
            const gateway = TimeWherePlatform.syncGateway;
            const origin = 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app';
            if (!gateway || gateway.origin !== origin || gateway.extension !== chrome.runtime.id ||
                !await chrome.permissions.contains({ origins: [origin + '/sync/v1/*'] })) {
                throw Error('missing controlled gateway or host permission');
            }
            const base = await api.buildLocalSyncDocument(db);
            const task = { id: 'fixture', title: 'synthetic', duration: 45 };
            await db.db.tasks.put(task);
            await api.markEntityDirty(db, 'tasks', task.id, task);
            let mode = 'unpaired', registered, wrongAccount = false, reads = 0;
            const posts = [], violations = [];
            const client = api.createDriveAppDataClient({
                authAdapter: {
                    getAccountInfo: async () => ({ account_key: wrongAccount ? 'other' : 'fixture' }),
                    getToken: async () => ({ token: 'synthetic' }), invalidateToken: async () => {}
                },
                fetchImpl: async (url, options) => {
                    const request = new URL(url);
                    if (request.origin === 'https://www.googleapis.com' && (options.method || 'GET') === 'GET' &&
                        request.pathname.startsWith('/drive/v3/files')) {
                        reads++;
                        return Response.json(request.searchParams.get('alt') === 'media' ? base : { files: [{ id: 'fixture' }] });
                    }
                    if (url !== origin + '/sync/v1/commit' || options.method !== 'POST') {
                        violations.push('unexpected destination or method');
                        throw Error('no direct write');
                    }
                    const payload = JSON.parse(options.body);
                    if (options.credentials !== 'omit' || options.redirect !== 'error' ||
                        new Headers(options.headers).has('authorization') || 'pairing' in payload ||
                        payload.delta.device !== registered?.device || !payload.signature ||
                        !payload.delta.put.some(item => item.table === 'tasks' && item.id === 'fixture')) {
                        violations.push('unexpected gateway envelope');
                    }
                    posts.push(mode);
                    if (mode === 'registered') {
                        for (const { table, id, record, updated_at } of payload.delta.put) {
                            const key = table + ':' + id;
                            const hash = api.hashValue(record);
                            base.entities[key] = { key, table, id, record, updated_at, hash, last_synced_hash: hash,
                                source_device_id: payload.delta.device, dirty: false };
                        }
                        base.manifest.entity_count = Object.keys(base.entities).length;
                        return Response.json({ status: 'verified' });
                    }
                    if (mode === 'offline') throw new TypeError('Failed to fetch');
                    if (mode === 'unconfirmed') return Response.json({ status: 'verified' });
                    return Response.json({ reason: 'access_denied' }, { status: 403 });
                }
            });
            await db.setSetting('google_sync_account_key', 'fixture');
            const probe = async () => {
                try {
                    const r = await api.runAutoSync(db, client, { force: true });
                    return r.status;
                } catch (e) { return e.code || e.name; }
            };
            const runtime = () => TimeWhereSyncRuntimeService.createSyncRuntimeService({
                platform_scope: 'chrome_page_runtime', db, api, driveClientFactory: () => client
            });
            const tick = async (reason = 'interval') => {
                await api.saveGoogleSyncState(db, { last_run_at: new Date(Date.now() - 181000).toISOString() });
                const runner = runtime();
                try {
                    const result = await runner.requestRun({ reason });
                    return result.reason || result.status;
                } finally { runner.stop(); }
            };
            await api.saveGoogleSyncState(db, { status: 'connected', connected_at: new Date().toISOString() });
            const outcomes = [await tick()];
            const before = reads;
            outcomes.push(await tick('background_alarm'));
            const quiet = reads === before && !(await api.readSyncMeta(db))['tasks:fixture'].pending_uploads;
            registered = await api.prepareSyncDevice();
            mode = 'awaitingApproval';
            outcomes.push(await tick());
            const pending = (await api.readSyncMeta(db))['tasks:fixture'];
            const protectedEdit = pending.dirty && !pending.pending_uploads;
            mode = 'registered';
            outcomes.push(await tick('background_alarm'));
            const recovered = (await api.getGoogleSyncState(db)).status === 'connected' &&
                !(await api.readSyncMeta(db))['tasks:fixture'].dirty;
            const edited = { ...task, title: 'second edit' };
            await db.db.tasks.put(edited);
            await api.markEntityDirty(db, 'tasks', task.id, edited);
            for (mode of ['denied', 'offline', 'unconfirmed']) outcomes.push(await probe());
            wrongAccount = true;
            outcomes.push(await probe());
            return { outcomes, posts, quiet, protectedEdit, recovered, violations, unexpectedAuth, dirty: (await api.readSyncMeta(db))['tasks:fixture'].dirty,
                retained: (await db.db.tasks.get('fixture'))?.duration === 45 };
        });
        assert.deepEqual(result, {
            outcomes: ['sync_device_not_paired', 'sync_device_not_paired', 'sync_device_not_paired', 'synced',
                'sync_gateway_rejected', 'google_write_unconfirmed',
                'google_write_unconfirmed', 'account_mismatch'],
            posts: ['awaitingApproval', 'registered', 'denied', 'offline', 'unconfirmed'],
            quiet: true, protectedEdit: true, recovered: true, violations: [], unexpectedAuth: 0, dirty: true, retained: true
        });
        assert.deepEqual(requests, []);
        console.log('PASS: store ZIP offline runtime, automatic pairing recovery, rejection cases, edit retained, no direct write');
    } finally {
        await context.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
