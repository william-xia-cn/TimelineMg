import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import test from 'node:test';
import { jwtVerifier } from '../src/auth.js';
import { CODEX_CLIENT, MANAGE_CLIENT, createIssuer, pilotSubject, type LoginAttempt } from '../src/issuer.js';
import { driveConsentPage } from '../src/pilot-connect.js';
import { parsePilotAccounts, pilotSpaceId } from '../src/pilot-config.js';

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const resource = 'https://mcp.example.test/mcp';
const codexRedirect = 'http://127.0.0.1:48937/callback';
const manageRedirect = 'https://mcp.example.test/google/pilot/callback';
const generateKeys = () => [
    { ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), kid: 'es-1' },
    { ...generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }), kid: 'rs-1' }
];

test('pilot configuration permits adding C without replacing A or B', () => {
    const a = { id: 'pilot-a', email: 'first@example.test' };
    const b = { id: 'pilot-b', email: 'second@example.test' };
    const c = { id: 'pilot-c', email: 'Third@example.test' };
    assert.deepEqual(parsePilotAccounts([a, b]), [a, b]);
    assert.deepEqual(parsePilotAccounts([a, b, c]), [a, b, { ...c, email: 'third@example.test' }]);
    assert.throws(() => parsePilotAccounts([a, c]));
    assert.throws(() => parsePilotAccounts([a, b, { ...c, email: 'FIRST@example.test' }]));
    assert.throws(() => parsePilotAccounts([a, b, { ...c, id: 'pilot-d' }]));
    assert.equal(pilotSpaceId.safeParse('pilot-c').success, true);
});

test('Drive consent uses a separate top-level navigation to an exact Google URL', () => {
    const page = driveConsentPage('https://accounts.google.com/o/oauth2/v2/auth?client_id=demo&state=sample');
    assert.match(page, /rel="noreferrer" href="https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?client_id=demo&amp;state=sample"/);
    assert.doesNotMatch(page, /<(form|script)\b/);
    assert.throws(() => driveConsentPage('https://accounts.google.com.example.test/o/oauth2/v2/auth'));
    assert.throws(() => driveConsentPage('https://accounts.google.com/other'));
});

async function unusedPort() {
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    assert.ok(address && typeof address === 'object');
    await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    return address.port;
}

test('issuer requires PKCE and produces audience-bound access tokens for only the allowed account and client', async t => {
    const port = await unusedPort();
    const origin = `http://127.0.0.1:${port}`;
    const attempts = new Map<string, LoginAttempt>();
    let signedIn = 'test-a';
    const server = createIssuer({
        issuer: origin, resource, jwks: { keys: generateKeys() }, cookieKey: randomBytes(32).toString('base64url'),
        codexRedirect, manageRedirect,
        google: {
            async begin(attempt) { return new URL('/authorize-ui?state=' + attempt.state + '&code=synthetic', origin); },
            async finish() { return { email: signedIn + '@example.test', googleSubject: signedIn }; }
        },
        attempts: {
            async put(key, attempt) { attempts.set(key, attempt); },
            async take(key) { const attempt = attempts.get(key) ?? null; attempts.delete(key); return attempt; }
        },
        async allowAccount({ googleSubject }) { return ['test-a', 'test-b'].includes(googleSubject); }
    });
    await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const jwks = origin + '/jwks';
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
        const metadata = await (await fetch(origin + path)).json();
        assert.equal(metadata.jwks_uri, jwks);
        assert.ok(metadata.scopes_supported.includes('tasks.read'));
    }
    const verify = jwtVerifier({ issuer: origin, jwksUrl: jwks, audience: resource });
    const authorize = (client: string, redirect: string, scope: string, target = resource) => new URL('/auth?' +
        new URLSearchParams({ client_id: client, redirect_uri: redirect, response_type: 'code',
            resource: target, scope, code_challenge: challenge, code_challenge_method: 'S256', state: 'local-test' }), origin);

    const withoutPkce = authorize(CODEX_CLIENT, codexRedirect, 'tasks.read');
    withoutPkce.searchParams.delete('code_challenge');
    withoutPkce.searchParams.delete('code_challenge_method');
    const denied = await fetch(withoutPkce, { redirect: 'manual' });
    assert.equal(new URL(denied.headers.get('location')!).searchParams.get('error'), 'invalid_request');
    const wrongTarget = await fetch(authorize(CODEX_CLIENT, codexRedirect, 'tasks.read', 'https://other.example.test/mcp'), { redirect: 'manual' });
    assert.equal(new URL(wrongTarget.headers.get('location')!).searchParams.get('error'), 'invalid_target');

    const offline = 'tasks.read offline_access';
    const silent = authorize(CODEX_CLIENT, codexRedirect, offline);
    silent.searchParams.set('prompt', 'none');
    const silentResponse = await fetch(silent, { redirect: 'manual' });
    const silentCallback = new URL(silentResponse.headers.get('location')!);
    assert.equal(silentCallback.origin + silentCallback.pathname, codexRedirect);
    assert.equal(silentCallback.searchParams.get('error'), 'login_required');
    assert.equal(silentCallback.searchParams.get('state'), 'local-test');

    async function login(client: string, redirect: string, scope: string, prompt?: string, expectRenewal = false) {
        const jar = new Map<string, { value: string; path: string }>();
        const request = async (location: string | URL, method = 'GET', from = origin) => {
            const url = new URL(location, origin);
            assert.equal(url.origin, origin);
            const cookie = [...jar].filter(([, entry]) => url.pathname.startsWith(entry.path))
                .map(([name, entry]) => name + '=' + entry.value).join('; ');
            const response = await fetch(url, { method, redirect: 'manual', headers: {
                cookie, ...(method === 'POST' ? { origin: from } : {})
            } });
            for (const set of response.headers.getSetCookie()) {
                const [pair, ...attrs] = set.split('; ');
                const [name, value] = pair.split('=');
                const path = attrs.find(attr => /^path=/i.test(attr))?.slice(5) ?? '/';
                if (value) jar.set(name, { value, path });
                else jar.delete(name);
            }
            return response;
        };
        const authorization = authorize(client, redirect, scope);
        if (prompt) authorization.searchParams.set('prompt', prompt);
        const initial = await request(authorization);
        assert.equal(initial.status, 303, await initial.text());
        const start = initial.headers.get('location')!;
        const form = await request(start);
        assert.equal(form.headers.get('referrer-policy'), 'same-origin');
        assert.match(form.headers.get('content-security-policy')!, /form-action 'self' https:\/\/accounts\.google\.com;/);
        assert.equal((await request(start, 'POST', 'null')).status, 403);
        assert.equal((await request(start, 'POST', 'https://cross-origin.test')).status, 403);
        const google = await request(start, 'POST');
        assert.equal(google.status, 303, await google.text());
        assert.equal(google.headers.get('referrer-policy'), 'no-referrer');
        const auth = await request(google.headers.get('location')!);
        if (signedIn === 'unlisted') {
            assert.equal(auth.status, 403);
            return null;
        }
        assert.equal(auth.status, 303, await auth.text());
        const resume = await request(auth.headers.get('location')!);
        assert.equal(resume.status, 303, await resume.text());
        const consentForm = await request(resume.headers.get('location')!);
        assert.ok(consentForm.headers.get('content-security-policy')?.includes("form-action 'self' " + new URL(redirect).origin + ';'));
        assert.equal((await consentForm.text()).includes('续期'), expectRenewal);
        const consent = await request(resume.headers.get('location')!, 'POST');
        assert.equal(consent.status, 303, await consent.text());
        const result = await request(consent.headers.get('location')!);
        assert.ok(result.headers.get('location'), await result.text());
        const code = new URL(result.headers.get('location')!).searchParams.get('code');
        assert.ok(code);
        const exchange = new URLSearchParams({ grant_type: 'authorization_code', client_id: client, code,
            redirect_uri: redirect, code_verifier: verifier, resource });
        const token = await fetch(origin + '/token', { method: 'POST', body: exchange });
        assert.equal(token.status, 200, await token.clone().text());
        if (!expectRenewal) {
            assert.equal((await fetch(origin + '/token', { method: 'POST', body: exchange })).status, 400);
        }
        const payload = await token.json();
        assert.equal(payload.expires_in, 600);
        return { caller: await verify(payload.access_token), refreshToken: payload.refresh_token as string | undefined };
    }
    const aCaller = { subject: pilotSubject('test-a'), clientId: CODEX_CLIENT, scopes: ['tasks.read'] };
    const a = await login(CODEX_CLIENT, codexRedirect, 'tasks.read access.manage');
    assert.deepEqual(a, { caller: aCaller, refreshToken: undefined });

    const refresh = (client: string, refreshToken: string) => fetch(origin + '/token', {
        method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client,
            refresh_token: refreshToken, resource })
    });
    for (const prompt of [undefined, 'login', 'consent']) {
        const renewable = await login(CODEX_CLIENT, codexRedirect, offline, prompt, true);
        assert.deepEqual(renewable?.caller, aCaller);
        assert.ok(renewable?.refreshToken);
        const renewal = await refresh(CODEX_CLIENT, renewable.refreshToken);
        assert.equal(renewal.status, 200);
        const renewed = await renewal.json();
        assert.equal(renewed.expires_in, 600);
        assert.deepEqual(await verify(renewed.access_token), aCaller);
        assert.ok(renewed.refresh_token);
        assert.notEqual(renewed.refresh_token, renewable.refreshToken);
        assert.equal((await refresh(CODEX_CLIENT, renewed.refresh_token)).status, 200);
        const replay = await refresh(CODEX_CLIENT, renewable.refreshToken);
        assert.equal(replay.status, 400);
        assert.equal((await replay.json()).error, 'invalid_grant');
    }

    signedIn = 'test-b';
    const b = await login(MANAGE_CLIENT, manageRedirect, 'tasks.read access.manage offline_access', 'consent');
    assert.deepEqual(b, { caller: { subject: pilotSubject('test-b'), clientId: MANAGE_CLIENT, scopes: ['access.manage'] },
        refreshToken: undefined });
    const manageRefresh = await refresh(MANAGE_CLIENT, 'synthetic-refresh-token');
    assert.equal(manageRefresh.status, 400);
    assert.equal((await manageRefresh.json()).error, 'unauthorized_client');
    signedIn = 'unlisted';
    assert.equal(await login(CODEX_CLIENT, codexRedirect, 'tasks.read'), null);

    await t.test('Codex has a rolling 24-hour idle window without extending access tokens', async t => {
        const issuedAt = Math.floor(Date.now() / 1000) * 1000;
        t.mock.timers.enable({ apis: ['Date'], now: issuedAt });
        const hour = 60 * 60 * 1000;
        const atHours = (hours: number, offset = 0) => t.mock.timers.setTime(issuedAt + hours * hour + offset);
        signedIn = 'test-a';
        const issue = async () => {
            const result = await login(CODEX_CLIENT, codexRedirect, offline, undefined, true);
            assert.ok(result?.refreshToken);
            return result.refreshToken;
        };
        const renew = async (refreshToken: string) => {
            const response = await refresh(CODEX_CLIENT, refreshToken);
            assert.equal(response.status, 200);
            const result = await response.json();
            assert.equal(result.expires_in, 600);
            assert.deepEqual(await verify(result.access_token), aCaller);
            assert.ok(result.refresh_token);
            assert.notEqual(result.refresh_token, refreshToken);
            return result.refresh_token as string;
        };
        const reject = async (refreshToken: string) => {
            const response = await refresh(CODEX_CLIENT, refreshToken);
            assert.equal(response.status, 400);
            assert.equal((await response.json()).error, 'invalid_grant');
        };
        const overnight = await issue();
        const forReplay = await issue();
        const nearExpiry = await issue();
        const atExpiry = await issue();

        atHours(8);
        const rotated = await renew(overnight);
        const replaySuccessor = await renew(forReplay);
        await reject(forReplay);
        await reject(replaySuccessor);

        atHours(24, -1000);
        await renew(nearExpiry);
        atHours(24);
        await reject(atExpiry);
        // An unrelated grant still works, measured from its last rotation.
        atHours(32, -1000);
        await renew(rotated);
    });
});
