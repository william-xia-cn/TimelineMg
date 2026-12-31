// 同一临时配置重启 Chromium。使用真实扩展、IndexedDB 和本地网关逻辑，
// Google 身份与 Drive 全为内存替身，绝不启动用户配置或连接外网。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { chromium } = require(process.env.TIMEWHERE_PLAYWRIGHT_MODULE || 'playwright');
const build = process.env.TIMEWHERE_MCP_TEST_BUILD || path.resolve(__dirname, '../services/cloud-mcp/build');
const { ChromeSync } = require(path.join(build, 'src/chrome-sync.js'));
const { FirestoreWriteJournal } = require(path.join(build, 'src/write-journal.js'));
const { firestoreDouble } = require(path.join(build, 'test/firestore-double.js'));
const { CODEX_CLIENT, pilotSubject } = require(path.join(build, 'src/issuer.js'));
const extension = fs.realpathSync(process.env.TIMEWHERE_UNPACKED);
const lab = fs.readFileSync(path.join(extension, 'shared/js/google-sync.js'), 'utf8')
    .match(/const ISOLATED_SYNC_ID = '([0-9a-f]{32})'/)?.[1];
const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8'));
const origin = 'https://timewhere-sync-041-541406150907.asia-east1.run.app';
assert.ok(lab && manifest.name === 'TimeWhere - Gateway Isolated');
assert.deepEqual(manifest.host_permissions.filter(p => p.endsWith('/sync/v1/*')), [origin + '/sync/v1/*']);
const id = 'pilot-a', subject = pilotSubject('fixture'), fileId = 'fixture';
const key = 'tasks:restart-probe';
const tempRoot = fs.realpathSync(os.tmpdir());
const profile = fs.mkdtempSync(path.join(tempRoot, 'timewhere-restart-'));
let context, head, enrollment, gateway, offline = false, writes = 0, attempts = 0;
const errors = [];

function makeGateway() {
    const bytes = () => Buffer.from(JSON.stringify(head));
    return new ChromeSync({
        grants: new Map([[id, { fileId, subject }]]), journal: new FirestoreWriteJournal(firestoreDouble().db),
        vault: { decrypt: async () => 'fake' },
        store: { getSpace: async () => ({ id, ownerSubject: subject, generation: 1, googleSubject: 'fixture',
            grants: [{ subject, clientId: CODEX_CLIENT, scopes: ['tasks.read'] }],
            binding: { fileId, googleSubject: 'fixture', encryptedRefreshToken: 'fake' } }) },
        google: { refresh: async () => 'fake', findSyncFile: async () => ({ id: fileId }),
            downloadSyncFile: async () => bytes(),
            syncFileContent: async () => ({ revision: String(writes), checksum: createHash('md5').update(bytes()).digest('hex') }),
            replaceBoundSyncFile: async (_, __, data) => { writes++; head = JSON.parse(data); } }
    }, [{ ...enrollment, space: id, generation: 1 }], origin);
}

async function until(page, predicate, arg, timeout = 45000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (await page.evaluate(predicate, arg)) return;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    const status = await page.evaluate(async () => {
        const s = await TimeWhereChromeSyncService.getStatus();
        return [s.status, s.last_reason, s.last_trigger_reason, s.retryable, s.failure_count];
    });
    throw Error('Timed out: ' + JSON.stringify(status));
}

async function boot() {
    if (context) await context.close();
    context = await chromium.launchPersistentContext(profile, {
        executablePath: process.env.TIMEWHERE_CHROMIUM || chromium.executablePath(),
        headless: true, offline: true, timeout: 120000,
        args: ['--no-first-run', '--disable-background-networking', '--disable-component-update', '--disable-gpu',
            '--disable-sync', '--disable-default-apps', '--host-resolver-rules=MAP * ~NOTFOUND',
            '--disable-extensions-except=' + extension, '--load-extension=' + extension]
    });
    await context.route(/^https?:/, route => { errors.push('external'); return route.abort(); });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 60000 });
    const ext = 'chrome-extension://' + new URL(worker.url()).host;
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.name));
    await page.exposeFunction('fixtureFetch', async (url, method, body) => {
        if (offline) { attempts++; return null; }
        if (method === 'POST' && url === origin + '/sync/v1/commit') {
            const submission = JSON.parse(body);
            delete submission.pairing;
            return gateway.submit(ext, submission);
        }
        assert.equal(method, 'GET');
        assert.equal(new URL(url).origin, 'https://www.googleapis.com');
        if (url.includes('alt=media')) return head;
        const name = 'timewhere-041-isolated-' + lab + '.json';
        assert.equal(new URL(url).searchParams.get('q'), "name='" + name + "' and 'appDataFolder' in parents and trashed=false");
        return { files: [{ id: fileId, name, appProperties: { tw041: lab } }] };
    });
    await page.addInitScript(() => {
        globalThis.prompts = 0;
        chrome.identity.getProfileUserInfo = (_, done) => done({ id: 'fixture', email: 'test@example.invalid' });
        chrome.identity.getAuthToken = (options, done) => {
            if (options.interactive) prompts++;
            if (options.account?.id !== 'fixture') throw Error('unexpected account');
            done('synthetic');
        };
        globalThis.fetch = async (url, options) => {
            const data = await fixtureFetch(String(url), options.method || 'GET', options.body);
            if (data === null) throw new TypeError('Failed to fetch');
            return Response.json(data);
        };
    });
    await page.goto(ext + '/pages/settings/settings.html', { waitUntil: 'domcontentloaded', timeout: 120000 });
    await until(page, async () => {
        const s = await TimeWhereChromeSyncService.getStatus();
        return s.started && !s.running && !s.queued;
    });
    return page;
}

async function editAndExit(page, duration) {
    await page.evaluate(async duration => {
        await TimeWhereDB.updateTask('restart-probe', { duration });
        if (!(await TimeWhereGoogleSync.readSyncMeta(TimeWhereDB))['tasks:restart-probe']?.dirty) throw Error('not dirty');
    }, duration);
    await context.close();
    context = null;
}

async function recover(expectDeletion) {
    offline = true;
    const previous = attempts;
    const page = await boot();
    await until(page, async () => (await TimeWhereChromeSyncService.getStatus()).retryable);
    const status = await page.evaluate(async () => {
        const s = await TimeWhereChromeSyncService.getStatus();
        return [s.status, s.last_reason, s.last_trigger_reason, s.retryable, !!s.last_run_at, s.failure_count];
    });
    console.log('Offline check', status, attempts - previous);
    assert.ok(attempts > previous);
    assert.equal(await page.evaluate(async () => (await TimeWhereGoogleSync.readSyncMeta(TimeWhereDB))['tasks:restart-probe'].dirty), true);
    // Do not call prepareSyncDevice here: the first signed write must reuse the persisted key.
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await until(page, async deleted => {
        const s = await TimeWhereChromeSyncService.getStatus();
        const task = await TimeWhereDB.db.tasks.get('restart-probe');
        return !s.running && !s.pending && !s.paused && !s.queued &&
            (deleted ? !task : task?.duration === 80 && task.notes === 'cloud edit' &&
                !(await TimeWhereGoogleSync.readSyncMeta(TimeWhereDB))['tasks:restart-probe'].dirty);
    }, expectDeletion, 95000);
    assert.equal(await page.evaluate(() => prompts), 0);
    assert.equal(await page.locator('#processGoogleConflictsBtn,.google-sync-conflict-row').count(), 0);
    assert.deepEqual(await page.evaluate(() => TimeWhereGoogleSync.prepareSyncDevice()), enrollment);
    return page;
}

(async () => {
    const first = await boot();
    const seeded = await first.evaluate(async () => {
        const db = TimeWhereDB, api = TimeWhereGoogleSync;
        const device = await api.prepareSyncDevice();
        await db.db.plans.put({ id: 1, name: 'synthetic' });
        await db.db.tasks.put({ id: 'restart-probe', title: 'synthetic', plan_id: 1, duration: 45 });
        const snapshot = await api.buildLocalSyncDocument(db);
        return { snapshot, device };
    });
    head = seeded.snapshot;
    head.lab = lab;
    enrollment = seeded.device;
    gateway = makeGateway();
    await first.locator('#connectGoogleSyncBtn').click();
    await until(first, async () => {
        const s = await TimeWhereChromeSyncService.getStatus();
        return s.last_success_at && !s.running && !s.queued;
    });
    const base = writes;
    const row = head.entities[key];
    row.record.notes = 'cloud edit';
    row.hash = row.last_synced_hash = await first.evaluate(r => TimeWhereGoogleSync.hashValue(r), row.record);
    await editAndExit(first, 80);
    const second = await recover(false);
    assert.equal(writes, base + 1);
    assert.equal(head.entities[key].record.duration, 80);
    assert.equal(head.entities[key].record.notes, 'cloud edit');
    console.log('PASS: persisted edit and device, signed once, automatic cross-field recovery');
    const merged = head.entities[key];
    await editAndExit(second, 90);
    delete head.entities[key];
    head.tombstones[key] = { table: 'tasks', id: 'restart-probe', deleted_at: new Date().toISOString(), last_synced_hash: merged.hash };
    const third = await recover(true);
    assert.equal(writes, base + 1);
    assert.equal(head.entities[key], undefined);
    assert.ok(await third.evaluate(async () => (await TimeWhereDB.getSetting('google_sync_recovery')).some(x => x.record.duration === 90)));
    assert.deepEqual(errors, []);
    console.log('PASS: second restart, remote deletion retained, no resurrection or manual conflict prompt');
})().catch(e => { console.error(e.name, e.message.slice(0, 125), e.stack.split('\n').filter(l => l.includes('google-sync-restart.cjs')).slice(-2)); process.exitCode = 1; })
    .finally(async () => {
        await context?.close();
        const target = fs.realpathSync(profile);
        assert.equal(path.dirname(target), tempRoot);
        assert.match(path.basename(target), /^timewhere-restart-[A-Za-z0-9]+$/);
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    });
