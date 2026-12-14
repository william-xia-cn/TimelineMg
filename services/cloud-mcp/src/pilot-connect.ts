import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Firestore } from '@google-cloud/firestore';
import * as oidc from 'openid-client';
import { MANAGE_CLIENT } from './issuer.js';
import { IssuerStore } from './issuer-store.js';
import type { AdapterPayload } from 'oidc-provider';
import type { VerifyCaller } from './auth.js';
import type { Connections } from './connection.js';
import { ServiceError, type Store } from './types.js';
import { pilotFlowTtlSeconds, pilotSpaceId } from './pilot-config.js';

const startPath = '/google/pilot';
const redirectPath = startPath + '/callback';
const name = 'timewhere_pilot_connect';
const key = (state: string, secret: string) => createHash('sha256').update(state + secret).digest('hex');

export function driveConsentPage(authorizationUrl: string) {
    const target = new URL(authorizationUrl);
    if (target.origin !== 'https://accounts.google.com' || target.pathname !== '/o/oauth2/v2/auth' ||
        target.username || target.password || target.hash) throw new ServiceError('invalid_request');
    const href = target.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>TimeWhere MCP</title>' +
        '<h1>TimeWhere MCP</h1><p>测试账号身份已确认。</p>' +
        `<p><a rel="noreferrer" href="${href}">继续绑定 Google Drive</a></p></html>`;
}

export function pilotConnection(options: { origin: string; issuer: string; db: Firestore;
    store: Store; connections: Connections; verify: VerifyCaller }) {
    let discovery: Promise<oidc.Configuration> | undefined;
    const configuration = () => discovery ??= oidc.discovery(new URL(options.issuer), MANAGE_CLIENT, undefined,
        oidc.None()).catch(error => { discovery = undefined; throw error; });
    const attempts = new IssuerStore(options.db, 'TimeWherePilotManagement');
    const callback = options.origin + redirectPath;
    const clear = (res: ServerResponse, value: string, age: number) => res.setHeader('Set-Cookie',
        `${name}=${value}; Max-Age=${age}; Path=${redirectPath}; HttpOnly; Secure; SameSite=Lax`);

    return async function handle(req: IncomingMessage, res: ServerResponse, url: URL) {
        if (![startPath, redirectPath].includes(url.pathname)) return false;
        if (req.method !== 'GET') throw new ServiceError('invalid_request');

        if (url.pathname === startPath) {
            const verifier = oidc.randomPKCECodeVerifier();
            const state = oidc.randomState();
            const secret = randomBytes(32).toString('base64url');
            const target = oidc.buildAuthorizationUrl(await configuration(), {
                redirect_uri: callback, scope: 'access.manage', resource: options.origin + '/mcp',
                response_type: 'code', prompt: 'login', state,
                code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256'
            });
            await attempts.upsert(key(state, secret), { verifier } as AdapterPayload, pilotFlowTtlSeconds);
            clear(res, secret, pilotFlowTtlSeconds);
            res.writeHead(303, { Location: target.href });
            res.end();
            return true;
        }

        const state = url.searchParams.get('state') ?? '';
        const cookies = (req.headers.cookie ?? '').split(';').map(s => s.trim()).filter(s => s.startsWith(name + '='));
        const secret = cookies.length === 1 ? cookies[0].slice(name.length + 1) : '';
        clear(res, '', 0);
        const attempt = /^[A-Za-z0-9_-]{43}$/.test(state) && /^[A-Za-z0-9_-]{43}$/.test(secret)
            ? await attempts.take(key(state, secret)) : undefined;
        if (!attempt || typeof attempt.verifier !== 'string') throw new ServiceError('connection_attempt_expired');
        const tokens = await oidc.authorizationCodeGrant(await configuration(), url, {
            expectedState: state, pkceCodeVerifier: attempt.verifier
        }, { resource: options.origin + '/mcp' });
        const caller = await options.verify(tokens.access_token);
        if (!caller || caller.clientId !== MANAGE_CLIENT || !caller.scopes.includes('access.manage')) {
            throw new ServiceError('access_denied');
        }
        const spaces = (await options.store.listOwnedSpaces(caller.subject)).filter(space => pilotSpaceId.safeParse(space.id).success);
        if (spaces.length !== 1) throw new ServiceError('invalid_space_configuration');
        const result = await options.connections.start(caller, spaces[0].id, { useOwnerHint: true });
        const page = driveConsentPage(result.authorizationUrl);
        res.setHeader('Set-Cookie', [
            `${name}=; Max-Age=0; Path=${redirectPath}; HttpOnly; Secure; SameSite=Lax`,
            `timewhere_google_connection=${result.browserSecret}; Max-Age=${pilotFlowTtlSeconds}; Path=/google/callback; HttpOnly; Secure; SameSite=Lax`
        ]);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'" });
        res.end(page);
        return true;
    };
}
