import { Firestore } from '@google-cloud/firestore';
import type { JWKS, AdapterPayload } from 'oidc-provider';
import { CODEX_CLIENT, MANAGE_CLIENT, createIssuer, googleSignIn, pilotSubject, type LoginAttempt } from './issuer.js';
import { IssuerStore } from './issuer-store.js';
import { FirestoreStore } from './store.js';
import { parsePilotAccounts } from './pilot-config.js';

function env(name: string) {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing configuration: ${name}`);
    return value;
}

const issuer = new URL(env('TIMEWHERE_ISSUER_ORIGIN'));
const mcp = new URL(env('TIMEWHERE_MCP_ORIGIN'));
if ([issuer, mcp].some(url => url.protocol !== 'https:' || url.href !== url.origin + '/')) {
    throw new Error('Expected HTTPS origins');
}
const accounts = parsePilotAccounts(JSON.parse(env('TIMEWHERE_PILOT_ACCOUNTS')));
const jwks = JSON.parse(env('TIMEWHERE_ISSUER_JWKS')) as JWKS;
const cookieKey = env('TIMEWHERE_ISSUER_COOKIE_KEY');
if (Buffer.from(cookieKey, 'base64url').length < 32) throw new Error('Invalid cookie signing key');
const db = new Firestore();
const spaces = new FirestoreStore(db);
const login = new IssuerStore(db, 'TimeWherePilotLogin');
const app = createIssuer({
    issuer: issuer.origin, resource: mcp.origin + '/mcp', jwks, cookieKey,
    codexRedirect: env('TIMEWHERE_CODEX_REDIRECT'),
    manageRedirect: mcp.origin + '/google/pilot/callback',
    adapter: model => new IssuerStore(db, model),
    google: googleSignIn(issuer.origin, env('TIMEWHERE_LOGIN_GOOGLE_CLIENT_ID'), env('TIMEWHERE_LOGIN_GOOGLE_CLIENT_SECRET')),
    attempts: {
        async put(key, attempt, ttl) { await login.upsert(key, { attempt } as unknown as AdapterPayload, ttl); },
        async take(key) { return (await login.take(key) as unknown as { attempt?: LoginAttempt })?.attempt ?? null; }
    },
    async allowAccount({ email, googleSubject }) {
        const account = accounts.find(candidate => candidate.email === email);
        if (!account) return false;
        await spaces.ensurePilot({
            id: account.id, alias: '测试空间 ' + account.id.slice(-1).toUpperCase(),
            ownerSubject: pilotSubject(googleSubject), timezone: 'Asia/Shanghai',
            googleSubject,
            grants: [
                { clientId: CODEX_CLIENT, scopes: ['tasks.read'] },
                { clientId: MANAGE_CLIENT, scopes: ['access.manage'] }
            ]
        });
        return true;
    }
});
app.listen(Number(process.env.PORT ?? 8080), '0.0.0.0', () => console.log('TimeWhere OAuth issuer listening'));
