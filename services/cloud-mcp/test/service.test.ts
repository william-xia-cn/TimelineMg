import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { jwtVerifier } from '../src/auth.js';
import { Connections } from '../src/connection.js';
import { Google } from '../src/google.js';
import { pilotSubject } from '../src/issuer.js';
import { checkRemote } from '../src/remote-smoke.js';
import { createCloudMcp } from '../src/server.js';
import { assertAttemptOwner } from '../src/store.js';
import { Queries } from '../src/tasks.js';
import { permissions, requireSpace, ServiceError, type Caller, type ConnectionAttempt, type CredentialVault, type Space, type Store } from '../src/types.js';

const issuer = 'https://issuer.example.invalid';
const driveScope = 'https://www.googleapis.com/auth/drive.appdata';
const signingKey = await generateKeyPair('RS256');
const publicKey = { ...await exportJWK(signingKey.publicKey), kid: 'test-key', alg: 'RS256', use: 'sig' };
const record = {
    id: 'one', title: 'Task one', progress: 'in_progress', due_date: '2026-12-20', plan_id: 7,
    notes: 'Practice notes\n' + 'a'.repeat(5000) + '\nhttps://example.invalid/practice/one',
    description: 'Reference [practice page](https://example.invalid/practice/reference)',
    checklist: [{ id: 'check', title: 'Review', checked: true, hidden: 'nested-private-marker' }, null],
    labels: [5, { hidden: 'nested-private-marker' }],
    source_url: 'https://example.invalid/private-feed-marker'
};
const fixture = {
    schema: 'timewhere-sync-v1',
    version: 1,
    cloud_updated_at: '2026-12-14T08:20:00.000Z',
    entities: {
        'tasks:one': { id: 'one', table: 'tasks', record },
        'tasks:two': { id: 'two', table: 'tasks', record: { ...record, id: 'two', title: 'Task two', notes: undefined } },
        'tasks:deleted': { id: 'deleted', table: 'tasks', record: { ...record, id: 'deleted' } },
        'settings:drive': { id: 'drive', record: { token: 'context-secret-marker' } }
    },
    tombstones: { 'tasks:deleted': { id: 'deleted' } }
};

const spaces = new Map<string, Space>();
const attempts = new Map<string, ConnectionAttempt>();
const store: Store = {
    getSpace: async id => spaces.get(id) ?? null,
    listOwnedSpaces: async subject => [...spaces.values()].filter(s => s.ownerSubject === subject),
    saveAttempt: async (key, attempt) => { attempts.set(key, attempt); },
    consumeAttempt: async key => {
        const found = attempts.get(key) ?? null;
        attempts.delete(key);
        return found;
    },
    connect: async (attempt, binding) => {
        const space = spaces.get(attempt.spaceId);
        if (!space) throw new ServiceError('connection_attempt_expired');
        assertAttemptOwner(space, attempt);
        spaces.set(space.id, { ...space, binding, googleSubject: binding.googleSubject, generation: space.generation + 1 });
    },
    disconnect: async (caller, id) => {
        const space = requireSpace(spaces.get(id) ?? null, caller, 'access.manage');
        spaces.set(id, { ...space, binding: undefined, generation: space.generation + 1 });
    }
};

const vault: CredentialVault = {
    encrypt: async (spaceId, value) => `test-vault:${spaceId}:${value}`,
    decrypt: async (spaceId, value) => {
        const prefix = `test-vault:${spaceId}:`;
        assert.ok(value.startsWith(prefix));
        return value.slice(prefix.length);
    }
};

let activeDocument: unknown;
let activeDocumentB: unknown;
let listing: { files: object[]; nextPageToken?: string };
let revoke = false;
let revokeB = false;
let inaccessibleFile = false;
let simulateTimeout = false;
let knownPkceChallenge = '';
let googleSubject = 'google-user-a';
const requests: { url: URL; method: string }[] = [];
const matchingFile = { id: 'file-a', name: 'timewhere-sync-v1.json', modifiedTime: '2026-12-14T08:20:00.000Z' };
const google = new Google({
    clientId: 'test-web-client',
    clientSecret: 'test-client-secret-marker',
    redirectUri: 'https://mcp.example.invalid/google/callback',
    timeoutMs: 200,
    fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        requests.push({ url, method });
        if (url.host === 'oauth2.googleapis.com') {
            assert.equal(method, 'POST');
            assert.equal(url.pathname, '/token');
            const params = new URLSearchParams(String(init?.body));
            if (params.get('grant_type') === 'authorization_code') {
                assert.equal(createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url'), knownPkceChallenge);
                assert.equal(params.get('code'), 'fixture-code');
                return Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', scope: driveScope });
            }
            assert.equal(params.get('grant_type'), 'refresh_token');
            if (params.get('refresh_token') === 'test-refresh-b') {
                return revokeB ? Response.json({ error: 'invalid_grant' }, { status: 400 })
                    : Response.json({ access_token: 'test-access-b' });
            }
            assert.equal(params.get('refresh_token'), 'test-refresh');
            return revoke ? Response.json({ error: 'invalid_grant', description: 'private-error-marker' }, { status: 400 })
                : Response.json({ access_token: 'test-access' });
        }
        assert.equal(method, 'GET');
        const authorization = new Headers(init?.headers).get('authorization');
        const accountB = authorization === 'Bearer test-access-b';
        if (!accountB) assert.equal(authorization, 'Bearer test-access');
        if (url.host === 'openidconnect.googleapis.com') return Response.json({ sub: googleSubject });
        assert.equal(url.host, 'www.googleapis.com');
        if (url.pathname === '/drive/v3/files') {
            assert.equal(url.searchParams.get('spaces'), 'appDataFolder');
            assert.equal(url.searchParams.get('q'),
                "name = 'timewhere-sync-v1.json' and 'appDataFolder' in parents and trashed = false");
            return Response.json(accountB ? { files: [{ ...matchingFile, id: 'file-b' }] } : listing);
        }
        assert.equal(url.pathname, accountB ? '/drive/v3/files/file-b' : '/drive/v3/files/file-a');
        assert.equal(url.searchParams.get('alt'), 'media');
        if (simulateTimeout) {
            await new Promise<void>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error()), { once: true }));
        }
        if (inaccessibleFile) return Response.json({ message: 'private-error-marker' }, { status: 401 });
        return Response.json(accountB ? activeDocumentB : activeDocument);
    }
});

const jwks = createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys: [publicKey] }));
});
const http = createCloudMcp({
    origin: 'http://127.0.0.1', issuer, store, connections: new Connections(store, google, vault),
    queries: new Queries(store, google, vault, Buffer.alloc(32, 12)),
    verify: token => verify(token)
});
let verify: ReturnType<typeof jwtVerifier>;
let baseUrl: string;

function start(server: ReturnType<typeof createServer>): Promise<string> {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            assert.ok(address && typeof address !== 'string');
            resolve(`http://127.0.0.1:${address.port}`);
        });
    });
}

before(async () => {
    const jwksUrl = await start(jwks);
    baseUrl = await start(http);
    verify = jwtVerifier({ issuer, jwksUrl, audience: `${baseUrl}/mcp` });
});
after(() => {
    http.closeAllConnections();
    jwks.closeAllConnections();
    http.close();
    jwks.close();
});

beforeEach(() => {
    activeDocument = structuredClone(fixture);
    activeDocumentB = structuredClone(fixture);
    listing = { files: [matchingFile] };
    requests.length = 0;
    revoke = false;
    revokeB = false;
    inaccessibleFile = false;
    simulateTimeout = false;
    googleSubject = 'google-user-a';
    knownPkceChallenge = '';
    spaces.clear();
    attempts.clear();
    const grants = [
        { clientId: 'reader', scopes: ['tasks.read'] },
        { clientId: 'admin', scopes: ['tasks.read', 'access.manage'] }
    ];
    const binding = { fileId: 'file-a', googleSubject: 'google-user-a', encryptedRefreshToken: 'test-vault:a:test-refresh' };
    spaces.set('a', { id: 'a', alias: 'Space A', timezone: 'Asia/Shanghai', ownerSubject: 'a-owner',
        grants, generation: 1, googleSubject: binding.googleSubject, binding });
    spaces.set('b', { id: 'b', alias: 'Space B', timezone: 'Europe/London', ownerSubject: 'b-owner', grants, generation: 0 });
});

async function token(subject = 'a-owner', clientId = 'admin', scope = 'tasks.read access.manage', options: {
    audience?: string | string[]; typ?: string; issuer?: string; expires?: string | number;
} = {}) {
    return new SignJWT({ client_id: clientId, scope })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ: options.typ ?? 'at+jwt' })
        .setSubject(subject).setIssuer(options.issuer ?? issuer).setIssuedAt()
        .setAudience(options.audience ?? `${baseUrl}/mcp`).setExpirationTime(options.expires ?? '1h')
        .sign(signingKey.privateKey);
}

async function withClient(run: (client: Client) => Promise<void>, credentials?: string) {
    const client = new Client({ name: 'integration-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${credentials ?? await token()}` } }
    });
    try {
        await client.connect(transport);
        await run(client);
    } finally {
        await client.close();
    }
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    return client.callTool({ name, arguments: args });
}
type Call = Awaited<ReturnType<typeof call>>;
function resultData(response: Call) {
    assert.ok(response.structuredContent);
    return response.structuredContent as Record<string, any>;
}
function errorIs(response: Call, reason: string) {
    assert.equal(response.isError, true);
    assert.equal(resultData(response).reason, reason);
    assert.doesNotMatch(JSON.stringify(response), /private-error-marker|test-client-secret-marker/);
}

test('MCP discovery and OAuth audience, issuer, expiry, token type and scope checks', async () => {
    const challenge = await fetch(`${baseUrl}/mcp`);
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers.get('www-authenticate') ?? '', /oauth-protected-resource\/mcp/);
    const metadata = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    assert.deepEqual((await metadata.json()).authorization_servers, [issuer]);
    for (const options of [
        { audience: 'https://wrong.example.invalid' },
        { audience: [`${baseUrl}/mcp`, 'https://other.example.invalid'] },
        { issuer: 'https://wrong.example.invalid' },
        { typ: 'JWT' },
        { expires: 2000 }
    ]) {
        const bad = await fetch(`${baseUrl}/mcp`, { headers: { Authorization: `Bearer ${await token(undefined, undefined, undefined, options)}` } });
        assert.equal(bad.status, 401);
    }
    const noScope = await fetch(`${baseUrl}/mcp`, {
        headers: { Authorization: `Bearer ${await token('a-owner', 'admin', 'access.manage')}` }
    });
    assert.equal(noScope.status, 403);
    assert.equal(requests.length, 0);
});

test('remote smoke accepts separate spaces and verifies that revoked B cannot read while A still can', async () => {
    const spaceB = spaces.get('b')!;
    spaces.set('b', { ...spaceB, googleSubject: 'google-user-b',
        binding: { fileId: 'file-b', googleSubject: 'google-user-b', encryptedRefreshToken: 'test-vault:b:test-refresh-b' } });
    const config = {
        endpoint: new URL('/mcp', baseUrl), spaceA: 'a', spaceB: 'b',
        tokenA: await token('a-owner', 'reader'), tokenB: await token('b-owner', 'reader')
    };
    assert.equal((await checkRemote({ ...config, stage: 'before-revocation' })).account_b_read, true);
    await assert.rejects(checkRemote({ ...config, stage: 'after-revocation' }), /revoked_account_still_readable/);
    revokeB = true;
    const after = await checkRemote({ ...config, stage: 'after-revocation' });
    assert.equal(after.account_a_read, true);
    assert.equal(after.account_b_reauthorization_required, true);
    assert.ok(requests.filter(r => r.url.host === 'www.googleapis.com').every(r => r.method === 'GET'));
});

test('real MCP client discovers only read tools and cannot cross spaces or pass Drive parameters', async () => {
    await withClient(async client => {
        const { tools } = await client.listTools();
        assert.deepEqual(tools.map(t => t.name).sort(),
            ['timewhere_space_status', 'timewhere_spaces_list', 'timewhere_task_get', 'timewhere_tasks_list']);
        assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
        const visible = resultData(await call(client, 'timewhere_spaces_list')).spaces;
        assert.deepEqual(visible.map((space: Space) => (space as unknown as {space_id: string}).space_id), ['a']);
        errorIs(await call(client, 'timewhere_space_status', { space_id: 'b' }), 'access_denied');
        assert.equal((await call(client, 'timewhere_tasks_list', { space_id: 'a', file_id: 'foreign' })).isError, true);
        assert.equal((await call(client, 'timewhere_task_create', { space_id: 'a', title: 'No write' })).isError, true);
        assert.equal((await call(client, 'timewhere_task_update', { space_id: 'a', task_id: 'one' })).isError, true);
        assert.equal((await call(client, 'timewhere_task_delete', { space_id: 'a', task_id: 'one' })).isError, true);
        assert.equal(requests.length, 0);
        const status = resultData(await call(client, 'timewhere_space_status', { space_id: 'a' }));
        assert.equal(status.cloud_updated_at, fixture.cloud_updated_at);
        assert.equal(status.device_sync_status, 'unknown');
        assert.equal(status.timezone, 'Asia/Shanghai');
        assert.ok(requests.filter(r => r.url.host === 'www.googleapis.com').every(r => r.method === 'GET'));
        assert.doesNotMatch(JSON.stringify(status), /file-a|test-refresh|google-user-a/);
    });
});

test('reads a valid empty sync document, then observes a later sync and handles download timeout', async () => {
    activeDocument = { ...fixture, entities: {}, tombstones: {} };
    await withClient(async client => {
        const run = () => call(client, 'timewhere_tasks_list', { space_id: 'a' });
        const empty = resultData(await run());
        assert.deepEqual(empty.tasks, []);
        assert.equal(empty.next_cursor, null);
        activeDocument = structuredClone(fixture);
        assert.equal(resultData(await run()).count, 2);
        simulateTimeout = true;
        errorIs(await run(), 'upstream_timeout');
    });
});

test('tasks.read returns full owned task notes and links in detail, but not in the list', async () => {
    await withClient(async client => {
        const spaces = resultData(await call(client, 'timewhere_spaces_list')).spaces;
        assert.deepEqual(spaces.map(({ space_id, permissions }: { space_id: string; permissions: string[] }) => [space_id, permissions]),
            [['a', ['tasks.read']]]);
        const response = await call(client, 'timewhere_task_get', { space_id: 'a', task_id: 'one' });
        assert.equal(resultData(response).task.notes, record.notes);
        assert.equal(resultData(response).task.description, record.description);
        assert.equal(resultData(response).snapshot_version, undefined);
        assert.deepEqual(resultData(response).task.checklist, [{ id: 'check', title: 'Review', checked: true }]);
        assert.deepEqual(resultData(response).task.labels, [5]);
        errorIs(await call(client, 'timewhere_task_get', { space_id: 'a', task_id: 'deleted' }), 'task_not_found');
        assert.doesNotMatch(JSON.stringify(response), /nested-private-marker|private-feed-marker|context-secret-marker/);
        const legacy = resultData(await call(client, 'timewhere_task_get', { space_id: 'a', task_id: 'two' })).task;
        assert.equal(legacy.notes, record.description);
        assert.equal(legacy.description, record.description);
    }, await token('a-owner', 'reader', 'tasks.read'));
    await withClient(async client => {
        const { tasks } = resultData(await call(client, 'timewhere_tasks_list', { space_id: 'a' }));
        assert.equal(tasks.length, 2);
        for (const task of tasks) {
            assert.equal(Object.hasOwn(task, 'notes'), false);
            assert.equal(Object.hasOwn(task, 'description'), false);
        }
    });
});

test('two bound owners can read their own notes but cannot probe each other\'s Drive', async () => {
    const googleSubject = 'google-user-b';
    spaces.set('b', { ...spaces.get('b')!, googleSubject,
        binding: { fileId: 'file-b', googleSubject, encryptedRefreshToken: 'test-vault:b:test-refresh-b' } });
    const notesB = 'Practice B: https://example.invalid/practice/space-b';
    const docB = structuredClone(fixture);
    docB.entities['tasks:one'].record.notes = notesB;
    activeDocumentB = docB;

    for (const [own, foreign, expectedNotes] of [['a', 'b', record.notes], ['b', 'a', notesB]]) {
        await withClient(async client => {
            const ownTask = resultData(await call(client, 'timewhere_task_get', { space_id: own, task_id: 'one' }));
            assert.equal(ownTask.task.notes, expectedNotes);
            const before = requests.length;
            const response = await call(client, 'timewhere_task_get', { space_id: foreign, task_id: 'one' });
            errorIs(response, 'access_denied');
            assert.equal(Object.hasOwn(resultData(response), 'task'), false);
            assert.equal(requests.length, before);
        }, await token(`${own}-owner`, 'reader', 'tasks.read'));
    }
});

test('filters and paginates across 200 tasks, rejecting altered filters and changed documents', async () => {
    const doc = structuredClone(fixture);
    const many = Object.fromEntries(Array.from({ length: 205 }, (_, n) => {
        const id = String(n).padStart(3, '0');
        return [`tasks:${id}`, { id, table: 'tasks', record: {
            ...record, id, title: 'Same title', due_date: n < 204 ? '2026-12-19' : '2026-12-21'
        } }];
    }));
    activeDocument = { ...doc, entities: many };
    await withClient(async client => {
        const filter = { space_id: 'a', progress: 'in_progress', plan_id: 7, date_to: '2026-12-20', limit: 200 };
        const first = resultData(await call(client, 'timewhere_tasks_list', filter));
        const second = resultData(await call(client, 'timewhere_tasks_list', { ...filter, cursor: first.next_cursor }));
        assert.equal(first.count, 200);
        assert.equal(first.tasks[199].id, '199');
        assert.deepEqual(second.tasks.map((task: { id: string }) => task.id), ['200', '201', '202', '203']);
        assert.equal(second.next_cursor, null);
        errorIs(await call(client, 'timewhere_tasks_list', { ...filter, limit: 199, cursor: first.next_cursor }), 'invalid_cursor');
        many['tasks:000'].record.title = 'Modified';
        errorIs(await call(client, 'timewhere_tasks_list', { ...filter, cursor: first.next_cursor }), 'stale_cursor');
    });
});

test('maps Google revocation, missing and ambiguous docs, binding changes and invalid schema to errors', async () => {
    await withClient(async client => {
        const run = () => call(client, 'timewhere_tasks_list', { space_id: 'a' });
        revoke = true;
        errorIs(await run(), 'reauthorization_required');
        revoke = false;
        inaccessibleFile = true;
        errorIs(await run(), 'reauthorization_required');
        inaccessibleFile = false;
        listing = { files: [] };
        errorIs(await run(), 'sync_document_missing');
        listing = { files: [matchingFile, { ...matchingFile, id: 'duplicate' }] };
        errorIs(await run(), 'ambiguous_sync_document');
        listing = { files: [{ ...matchingFile, id: 'other-file' }] };
        errorIs(await run(), 'sync_document_binding_changed');
        listing = { files: [matchingFile] };
        activeDocument = { ...fixture, version: 2 };
        errorIs(await run(), 'unsupported_sync_schema');
    });
});

test('Google approval uses one-time state, browser binding, PKCE and a stable owner binding', async () => {
    const adminToken = await token();
    const request = (path: string, data: unknown, bearer = adminToken) => fetch(baseUrl + path, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
    });
    const userWhoCannotManage = await token('a-owner', 'reader');
    assert.equal((await request('/google/connect', { space_id: 'a' }, userWhoCannotManage)).status, 403);
    assert.equal((await request('/google/connect', { space_id: 'b' })).status, 403);
    async function begin() {
        const started = await request('/google/connect', { space_id: 'a' });
        assert.equal(started.status, 200);
        const cookie = started.headers.get('set-cookie')?.split(';')[0];
        assert.ok(cookie);
        assert.match(started.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Lax/);
        const url = new URL((await started.json()).authorization_url);
        assert.equal(url.host, 'accounts.google.com');
        assert.equal(url.searchParams.get('access_type'), 'offline');
        assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
        assert.equal(url.searchParams.get('scope'), `openid ${driveScope}`);
        knownPkceChallenge = url.searchParams.get('code_challenge') ?? '';
        const callback = `${baseUrl}/google/callback?code=fixture-code&state=${url.searchParams.get('state')}`;
        return { cookie, callback };
    }
    const approval = await begin();
    assert.equal((await fetch(approval.callback)).status, 400);
    const connected = await fetch(approval.callback, { headers: { cookie: approval.cookie } });
    assert.deepEqual(await connected.json(), { status: 'connected' });
    assert.equal((await fetch(approval.callback, { headers: { cookie: approval.cookie } })).status, 400);
    assert.equal(spaces.get('a')?.generation, 2);
    const mismatch = await begin();
    googleSubject = 'different-google-account';
    assert.deepEqual(await (await fetch(mismatch.callback, { headers: { cookie: mismatch.cookie } })).json(),
        { reason: 'google_account_mismatch' });
    const pending = await begin();
    assert.equal((await request('/google/disconnect', { space_id: 'a' })).status, 200);
    assert.equal((await fetch(pending.callback, { headers: { cookie: pending.cookie } })).status, 400);
    assert.equal(spaces.get('a')?.binding, undefined);
    assert.equal(spaces.get('a')?.googleSubject, 'google-user-a');
    await withClient(async client => errorIs(await call(client, 'timewhere_space_status', { space_id: 'a' }),
        'reauthorization_required'));
    assert.ok(requests.filter(r => r.url.host === 'www.googleapis.com').every(r => r.method === 'GET'));
});

test('pilot Drive consent hints the verified owner and rejects a wrong account before reading Drive', async () => {
    const owner = pilotSubject('google-user-a');
    const caller: Caller = { subject: owner, clientId: 'pilot', scopes: ['access.manage'] };
    spaces.set('pilot-a', {
        id: 'pilot-a', alias: 'Pilot A', timezone: 'Asia/Shanghai', generation: 0, ownerSubject: owner,
        googleSubject: 'google-user-a', grants: [{ clientId: 'pilot', scopes: ['access.manage'] }]
    });
    const connections = new Connections(store, google, vault);
    const started = await connections.start(caller, 'pilot-a', { useOwnerHint: true });
    const url = new URL(started.authorizationUrl);
    assert.equal(url.searchParams.get('login_hint'), 'google-user-a');
    assert.equal(url.searchParams.get('prompt'), 'consent');
    knownPkceChallenge = url.searchParams.get('code_challenge') ?? '';
    googleSubject = 'google-user-b';
    const driveRequests = requests.filter(r => r.url.host === 'www.googleapis.com').length;
    await assert.rejects(connections.finish(url.searchParams.get('state')!, started.browserSecret, 'fixture-code'),
        { reason: 'google_account_mismatch' });
    assert.equal(requests.filter(r => r.url.host === 'www.googleapis.com').length, driveRequests);
    assert.equal(spaces.get('pilot-a')?.binding, undefined);
});

test('connection page starts Google authorization through the same origin', async () => {
    const page = await fetch(`${baseUrl}/google/connect`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    const script = /<script nonce="([^"]+)">([\s\S]+)<\/script>/.exec(html);
    assert.ok(script);
    assert.ok(page.headers.get('content-security-policy')?.includes(`script-src 'nonce-${script[1]}'`));
    assert.match(html, /type="password"/);
    assert.doesNotMatch(html, /localStorage|sessionStorage/);

    const accessToken = await token();
    const bearerInput = { value: accessToken };
    const spaceInput = { value: 'a' };
    const button = { disabled: false };
    const status = { textContent: '' };
    let submit: ((event: { preventDefault(): void }) => Promise<void>) | undefined;
    const form = {
        querySelector: () => button,
        addEventListener: (event: string, handler: typeof submit) => { assert.equal(event, 'submit'); submit = handler; }
    };
    const elements = { '#connect': form, '#space': spaceInput, '#token': bearerInput, '#status': status };
    let destination: URL | undefined;
    let callbackCookie = '';
    let externalRedirect = false;
    runInNewContext(script[2], {
        URL, AbortSignal,
        Error,
        document: { querySelector: (selector: keyof typeof elements) => elements[selector] },
        location: { assign: (href: string) => { destination = new URL(href); } },
        fetch: async (path: string, init: RequestInit) => {
            assert.equal(path, '/google/connect');
            assert.equal(init.credentials, 'same-origin');
            assert.equal(bearerInput.value, '');
            if (externalRedirect) return Response.json({ authorization_url: 'https://untrusted.example.invalid/' });
            const response = await fetch(baseUrl + path, { ...init, headers: { ...init.headers,
                Origin: 'http://127.0.0.1' } });
            callbackCookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
            return response;
        }
    });
    assert.ok(submit);
    let prevented = false;
    await submit({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(bearerInput.value, '');
    assert.ok(destination);
    assert.equal(destination.origin + destination.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.match(callbackCookie, /^timewhere_google_connection=/);
    knownPkceChallenge = destination.searchParams.get('code_challenge') ?? '';
    const callback = new URL('/google/callback', baseUrl);
    callback.searchParams.set('state', destination.searchParams.get('state') ?? '');
    callback.searchParams.set('code', 'fixture-code');
    assert.deepEqual(await (await fetch(callback, { headers: { Cookie: callbackCookie } })).json(), { status: 'connected' });
    destination = undefined;
    externalRedirect = true;
    bearerInput.value = accessToken;
    await submit({ preventDefault: () => {} });
    assert.equal(destination, undefined);
    assert.equal(bearerInput.value, '');
});
