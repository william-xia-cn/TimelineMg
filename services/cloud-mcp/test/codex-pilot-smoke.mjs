import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkCatalog, checkSnapshotVersion, readOnlyCall } from './pilot-smoke-contract.mjs';

const endpoint = 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app/mcp';
const own = process.argv[2];
const revoked = process.argv.includes('revoked');
const freshLogin = process.argv.includes('--login');
const globalRegistration = process.argv.includes('--global');
const listUnfinished = process.argv.includes('--list-unfinished');
const pilots = ['pilot-a', 'pilot-b', 'pilot-c'];
const modes = process.argv.slice(3).filter(arg => arg.startsWith('--expect-'));
assert.ok(modes.length <= 1 && modes.every(mode => ['--expect-read-only', '--expect-write'].includes(mode)));
const writable = modes[0] ? modes[0] === '--expect-write' : own === 'pilot-a' && !revoked;
assert.ok(pilots.includes(own) && (globalRegistration ? own === 'pilot-a' : process.env.CODEX_HOME));
assert.ok(!(listUnfinished && revoked));
assert.ok(!(freshLogin && revoked));
if (!globalRegistration) {
    const canonical = path => {
        const full = existsSync(path) ? realpathSync(path) : resolve(path);
        return process.platform === 'win32' ? full.toLowerCase() : full;
    };
    assert.ok(existsSync(process.env.CODEX_HOME), 'Independent CODEX_HOME must exist');
    assert.ok([homedir(), process.env.USERPROFILE, process.env.HOME].filter(Boolean).every(home =>
        canonical(process.env.CODEX_HOME) !== canonical(join(home, '.codex'))), 'Use an independent CODEX_HOME');
}
const server = globalRegistration ? 'timewhere_cloud_mcp'
    : own === 'pilot-a' ? 'timewhere_cloud_pilot' : 'timewhere_cloud_pilot_' + own.slice(-1);
const prefix = `mcp_servers.${server}`;
const otherSpaces = pilots.filter(id => id !== own);
const config = globalRegistration ? [] : [`${prefix}.url=${JSON.stringify(endpoint)}`,
    `${prefix}.oauth.client_id="timewhere-codex-pilot"`,
    `${prefix}.oauth.callback_url="http://127.0.0.1:48937/callback"`,
    `${prefix}.oauth.callback_port=48937`, 'mcp_oauth_credentials_store="keyring"'];
const child = spawn(process.env.TIMEWHERE_CODEX_EXECUTABLE || 'codex',
    ['app-server', ...config.flatMap(value => ['-c', value])], { windowsHide: true });
const pending = new Map();
let finishLogin;
const loginCompletion = new Promise(resolve => { finishLogin = resolve; });
let nextId = 0;
let phase = 'initialize';
const failPending = () => {
    for (const entry of pending.values()) entry.reject(new Error('codex_unavailable'));
    pending.clear();
};
child.on('error', failPending);
child.on('exit', failPending);
child.stderr.resume();
createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === 'mcpServer/oauthLogin/completed') finishLogin(message.params);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error('codex_rpc_error'));
    else request.resolve(message.result);
});
function rpc(method, params) {
    return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('codex_rpc_timeout')); }, 65000);
        pending.set(id, {
            resolve(value) { clearTimeout(timer); resolve(value); },
            reject(error) { clearTimeout(timer); reject(error); }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
}
function payload(result) {
    if (result.structuredContent) return result.structuredContent;
    try { return JSON.parse(result.content?.find(item => item.type === 'text')?.text); } catch { return {}; }
}
try {
    await rpc('initialize', { clientInfo: { name: 'timewhere_pilot', version: '0.1.0' },
        capabilities: { experimentalApi: true } });
    child.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
    if (freshLogin) {
        phase = 'oauth';
        const { authorizationUrl } = await rpc('mcpServer/oauth/login', {
            name: server, scopes: ['tasks.read', 'offline_access'], timeoutSecs: 210
        });
        const url = new URL(authorizationUrl);
        assert.equal(url.origin, 'https://timewhere-mcp-issuer-541406150907.asia-east1.run.app');
        url.searchParams.set('prompt', 'login');
        console.log(JSON.stringify({ pilot: own, authorize: url.href }));
        const result = await loginCompletion;
        assert.equal(result?.success, true);
    }
    phase = 'thread_start';
    const { thread } = await rpc('thread/start', { ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only' });
    const threadId = thread.id;
    phase = 'tools_list';
    const catalog = await rpc('mcpServerStatus/list', { threadId, serverName: server, detail: 'toolsAndAuthOnly' });
    const registration = catalog.data?.find(row => row.name === server);
    assert.ok(registration);
    if (!Object.keys(registration.tools ?? {}).length) {
        const auth = typeof registration.authStatus === 'string' && /^[A-Za-z_]{1,40}$/.test(registration.authStatus)
            ? registration.authStatus : 'unknown';
        console.error(JSON.stringify({ pilot: own, auth, tools: 0 }));
    }
    const toolCounts = checkCatalog(registration.tools ?? {}, writable);
    const call = readOnlyCall((tool, args) => rpc('mcpServer/tool/call', { threadId, server, tool, arguments: args }));
    phase = 'space_list';
    const listing = await call('timewhere_spaces_list');
    assert.equal(Boolean(listing.isError), false);
    const visible = payload(listing).spaces.map(space => space.space_id);
    if (visible.length !== 1 || visible[0] !== own) {
        console.error(JSON.stringify({ pilot: own, seesOwn: visible.includes(own), seesOther: otherSpaces.some(id => visible.includes(id)) }));
    }
    assert.deepEqual(visible, [own]);
    phase = 'cross_space';
    for (const other of otherSpaces) {
        for (const tool of ['timewhere_space_status', 'timewhere_tasks_list', 'timewhere_task_get',
            ...(writable ? ['timewhere_plans_list'] : [])]) {
            const result = await call(tool, { space_id: other, ...(tool === 'timewhere_task_get' ? { task_id: 'isolation-probe' } : {}) });
            assert.equal(result.isError, true);
            assert.equal(payload(result).reason, 'access_denied');
        }
    }
    if (writable && !revoked) {
        phase = 'plans';
        const plans = await call('timewhere_plans_list', { space_id: own });
        assert.equal(Boolean(plans.isError), false);
        assert.equal(payload(plans).space_id, own);
        assert.ok(Array.isArray(payload(plans).plans));
    }
    if (listUnfinished) {
        phase = 'unfinished_tasks';
        const rows = [];
        const timestamps = new Set();
        for (const progress of ['in_progress', 'not_started']) {
            let cursor;
            for (let page = 0; ; page++) {
                assert.ok(page < 30);
                const result = await call('timewhere_tasks_list', { space_id: own, progress, limit: 100, ...(cursor ? { cursor } : {}) });
                const data = payload(result);
                if (result.isError && /^[a-z_]{1,60}$/.test(data.reason ?? '')) throw new Error(data.reason);
                assert.equal(Boolean(result.isError), false);
                assert.equal(data.space_id, own);
                timestamps.add(data.cloud_updated_at ?? null);
                rows.push(...data.tasks.map(row => ({ title: row.title, due_date: row.due_date ?? null, progress })));
                cursor = data.next_cursor;
                if (!cursor) break;
            }
        }
        assert.equal(timestamps.size, 1);
        console.log(JSON.stringify({ pilot: own, cloudUpdatedAt: [...timestamps][0], tasks: rows }));
    } else {
    phase = 'drive_status';
    const status = await call('timewhere_space_status', { space_id: own });
    phase = 'tasks_list';
    const tasks = await call('timewhere_tasks_list', { space_id: own, limit: 1 });
    let detail = false;
    if (revoked) {
        for (const result of [status, tasks]) {
            assert.equal(result.isError, true);
            assert.equal(payload(result).reason, 'reauthorization_required');
        }
    } else {
        phase = 'drive_status';
        assert.equal(Boolean(status.isError), false);
        assert.equal(payload(status).data_source, 'google_drive');
        phase = 'tasks_list';
        assert.equal(Boolean(tasks.isError), false);
        const rows = payload(tasks).tasks;
        assert.ok(Array.isArray(rows) && rows.length <= 1);
        if (rows.length) {
            phase = 'task_detail';
            const result = await call('timewhere_task_get', { space_id: own, task_id: rows[0].id });
            assert.equal(Boolean(result.isError), false);
            assert.equal(payload(result).task.id, rows[0].id);
            checkSnapshotVersion(payload(result), writable);
            detail = true;
        }
    }
    console.log(JSON.stringify({ pilot: own, client: 'codex_app_server', ...toolCounts,
        crossSpaceDenied: true, driveReadable: !revoked, taskDetailChecked: detail, reauthorizationRequired: revoked }));
    }
} catch (error) {
    const label = typeof error?.message === 'string' && /^[a-z_]{1,60}$/.test(error.message) ? error.message : 'check_failed';
    console.error(JSON.stringify({ pilot: own, status: 'failed', phase, reason: label }));
    process.exitCode = 1;
} finally {
    child.stdin.end();
    child.kill();
}
