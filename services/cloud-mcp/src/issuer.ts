import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import Provider, { errors, type Adapter, type Configuration, type JWKS } from 'oidc-provider';
import * as oidc from 'openid-client';
import type { Caller } from './types.js';
import { pilotFlowTtlSeconds } from './pilot-config.js';

export const CODEX_CLIENT = 'timewhere-codex-pilot';
export const MANAGE_CLIENT = 'timewhere-connection-pilot';
const interactionPath = '/authorize-ui';
const ttlSeconds = pilotFlowTtlSeconds;
const codexRefreshTtlSeconds = 24 * 60 * 60;
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const pilotSubject = (googleSubject: string) => 'google:' + digest(googleSubject);

export interface LoginAttempt {
    uid: string;
    state: string;
    verifier: string;
    nonce: string;
}

type Account = { googleSubject: string; email: string };

interface IssuerOptions {
    issuer: string;
    resource: string;
    jwks: JWKS;
    cookieKey: string;
    codexRedirect: string;
    manageRedirect: string;
    adapter?: (model: string) => Adapter;
    google: {
        begin(attempt: LoginAttempt): Promise<URL>;
        finish(url: URL, attempt: LoginAttempt): Promise<Account>;
    };
    attempts: {
        put(key: string, attempt: LoginAttempt, ttl: number): Promise<void>;
        take(key: string): Promise<LoginAttempt | null>;
    };
    allowAccount(account: Account): Promise<boolean>;
}

export function googleSignIn(issuer: string, clientId: string, clientSecret: string) {
    let config: Promise<oidc.Configuration> | undefined;
    const configuration = () => config ??= oidc.discovery(new URL('https://accounts.google.com'),
        clientId, clientSecret, oidc.ClientSecretPost(clientSecret)).catch(error => {
        config = undefined;
        throw error;
    });
    return {
        async begin(attempt: LoginAttempt) {
            return oidc.buildAuthorizationUrl(await configuration(), {
                redirect_uri: issuer + interactionPath,
                scope: 'openid email',
                response_type: 'code',
                prompt: 'select_account',
                state: attempt.state,
                nonce: attempt.nonce,
                code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
                code_challenge_method: 'S256'
            });
        },
        async finish(url: URL, attempt: LoginAttempt): Promise<Account> {
            const tokens = await oidc.authorizationCodeGrant(await configuration(), url, {
                pkceCodeVerifier: attempt.verifier, expectedState: attempt.state, expectedNonce: attempt.nonce,
                idTokenExpected: true
            });
            const claims = tokens.claims();
            if (!claims?.sub || typeof claims.email !== 'string' || claims.email_verified !== true) {
                throw new Error('google_identity_unverified');
            }
            return { googleSubject: claims.sub, email: claims.email.trim().toLowerCase() };
        }
    };
}

function response(res: ServerResponse, status: number, html: string, formDestinations = '') {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': formDestinations ? 'same-origin' : 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; form-action 'self'${formDestinations}; frame-ancestors 'none'`,
        'X-Content-Type-Options': 'nosniff' });
    res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>TimeWhere MCP</title>' + html);
}

function getCookie(req: IncomingMessage, name: string) {
    const values = (req.headers.cookie ?? '').split(';').map(part => part.trim())
        .filter(part => part.startsWith(name + '='));
    return values.length === 1 ? values[0].slice(name.length + 1) : '';
}

function addCodexConsentPrompt(url: URL) {
    const params = url.searchParams;
    if (['client_id', 'scope', 'response_type', 'prompt'].some(key => params.getAll(key).length > 1) ||
        params.get('client_id') !== CODEX_CLIENT || params.get('response_type') !== 'code' ||
        !params.get('scope')?.split(' ').includes('offline_access')) return false;

    const prompts = (params.get('prompt') ?? '').split(' ').filter(Boolean);
    if (prompts.includes('none') || prompts.includes('consent')) return false;
    // oidc-provider filters offline_access before it decides whether to show its consent screen.
    params.set('prompt', [...prompts, 'consent'].join(' '));
    return true;
}

function issuerFailure(stage: string, error: unknown) {
    const data = error as { code?: unknown; error?: unknown; status?: unknown } | undefined;
    const code = typeof data?.code === 'number' || (typeof data?.code === 'string' && /^OAUTH_[A-Z0-9_]+$/.test(data.code))
        ? data.code : undefined;
    const oauthError = typeof data?.error === 'string' && /^(invalid_grant|invalid_client|invalid_request|access_denied)$/.test(data.error)
        ? data.error : undefined;
    console.warn(JSON.stringify({ event: 'issuer_interaction_failed', stage, code, oauthError }));
}

export function createIssuer(options: IssuerOptions) {
    const origin = new URL(options.issuer).origin;
    const secure = origin.startsWith('https:');
    const cookie = 'timewhere_mcp_login';
    const setLoginCookie = (res: ServerResponse, value: string, age: number) => res.setHeader('Set-Cookie',
        `${cookie}=${value}; Path=${interactionPath}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`);
    const resources = {
        [CODEX_CLIENT]: ['tasks.read'],
        [MANAGE_CLIENT]: ['access.manage']
    } as Record<string, string[]>;
    const config: Configuration = {
        adapter: options.adapter,
        clients: [[CODEX_CLIENT, options.codexRedirect], [MANAGE_CLIENT, options.manageRedirect]].map(([id, redirect]) => ({
            client_id: id, redirect_uris: [redirect], token_endpoint_auth_method: 'none',
            application_type: id === CODEX_CLIENT ? 'native' : 'web', response_types: ['code'],
            grant_types: id === CODEX_CLIENT ? ['authorization_code', 'refresh_token'] : ['authorization_code']
        })),
        jwks: options.jwks,
        pkce: { required: () => true },
        scopes: ['openid', 'offline_access'],
        ttl: {
            AccessToken: 600, AuthorizationCode: 90, Interaction: ttlSeconds, Session: 3600,
            RefreshToken: (_ctx, _token, client) => client.clientId === CODEX_CLIENT ? codexRefreshTtlSeconds : 3600
        },
        cookies: {
            keys: [options.cookieKey],
            short: { secure, httpOnly: true, sameSite: 'lax' },
            long: { secure, httpOnly: true, sameSite: 'lax' }
        },
        interactions: { url: () => interactionPath },
        features: {
            devInteractions: { enabled: false },
            userinfo: { enabled: false },
            rpInitiatedLogout: { enabled: false },
            resourceIndicators: {
                enabled: true,
                defaultResource: () => options.resource,
                useGrantedResource: () => true,
                getResourceServerInfo(_ctx, target, client) {
                    const allowed = resources[client.clientId];
                    if (target !== options.resource || !allowed) throw new errors.InvalidTarget();
                    return { audience: target, scope: allowed.join(' '), accessTokenFormat: 'jwt',
                        accessTokenTTL: 600, jwt: { sign: { alg: 'ES256' } } };
                }
            }
        },
        async findAccount(_ctx, sub) {
            return /^google:[A-Za-z0-9_-]{43}$/.test(sub) ? { accountId: sub, async claims() { return { sub }; } } : undefined;
        }
    };
    const provider = new Provider(options.issuer, config);
    provider.proxy = secure;
    provider.use(async (ctx, next) => {
        await next();
        if (['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server'].includes(ctx.path) && ctx.status === 200) {
            const metadata = ctx.body as { scopes_supported: string[] };
            metadata.scopes_supported.push('tasks.read', 'access.manage');
        }
    });
    const callback = provider.callback();

    const handleInteraction = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
        const interaction = await provider.interactionDetails(req, res);
        const clientId = String(interaction.params.client_id);
        const allowed = resources[clientId];
        if (!allowed) return response(res, 403, '<h1>客户端未获准使用</h1>');
        const name = clientId === CODEX_CLIENT ? 'Codex 只读查询' : '测试空间连接管理';
        if (req.method === 'POST') {
            if (req.headers.origin !== origin) return response(res, 403, '<h1>请求来源不符</h1>');
            res.setHeader('Referrer-Policy', 'no-referrer');
            if (interaction.prompt.name === 'login') {
                const browserSecret = oidc.randomState();
                const attempt = { uid: interaction.uid, state: oidc.randomState(),
                    verifier: oidc.randomPKCECodeVerifier(), nonce: oidc.randomNonce() };
                const target = await options.google.begin(attempt);
                await options.attempts.put(digest(attempt.state + browserSecret), attempt, ttlSeconds);
                setLoginCookie(res, browserSecret, ttlSeconds);
                res.writeHead(303, { Location: target.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
                return res.end();
            }
            if (interaction.prompt.name === 'consent' && interaction.session?.accountId) {
                const grant = interaction.grantId ? await provider.Grant.find(interaction.grantId)
                    : new provider.Grant({ accountId: interaction.session.accountId, clientId });
                if (!grant) return response(res, 400, '<h1>授权已失效，请重新开始</h1>');
                const details = interaction.prompt.details;
                if (Array.isArray(details.missingOIDCScope)) grant.addOIDCScope(details.missingOIDCScope as string[]);
                if (Array.isArray(details.missingOIDCClaims)) grant.addOIDCClaims(details.missingOIDCClaims as string[]);
                const requestedResource = (details.missingResourceScopes as Record<string, string[]> | undefined)?.[options.resource];
                if (requestedResource?.length) grant.addResourceScope(options.resource, requestedResource.filter(s => allowed.includes(s)));
                return provider.interactionFinished(req, res, { consent: { grantId: await grant.save() } }, { mergeWithLastSubmission: true });
            }
        }
        if (req.method === 'GET' && url.search !== '') {
            const state = url.searchParams.get('state') ?? '';
            const secret = getCookie(req, cookie);
            const attempt = /^[A-Za-z0-9_-]{43}$/.test(state) && /^[A-Za-z0-9_-]{43}$/.test(secret)
                ? await options.attempts.take(digest(state + secret)) : null;
            if (interaction.prompt.name !== 'login' || !attempt || attempt.uid !== interaction.uid) {
                return response(res, 400, '<h1>登录已失效，请重新开始</h1>');
            }
            setLoginCookie(res, '', 0);
            let phase = 'google_token_exchange';
            try {
                const account = await options.google.finish(url, attempt);
                phase = 'pilot_account_provision';
                if (!await options.allowAccount(account)) return response(res, 403, '<h1>请切换到获准的 TimeWhere 测试账号</h1>');
                phase = 'interaction_resume';
                return await provider.interactionFinished(req, res, {
                    login: { accountId: pilotSubject(account.googleSubject), remember: false }
                }, { mergeWithLastSubmission: false });
            } catch (error) {
                issuerFailure(phase, error);
                if (!res.headersSent) return response(res, 400, '<h1>授权未完成，请重新开始</h1>');
                res.end();
            }
            return;
        }
        if (req.method !== 'GET') return response(res, 400, '<h1>无效的授权请求</h1>');
        const renewal = clientId === CODEX_CLIENT && interaction.prompt.name === 'consent' &&
            String(interaction.params.scope ?? '').split(' ').includes('offline_access')
            ? '<p>同意后，Codex 可以在访问令牌到期后续期，权限仍限于只读查询。</p>' : '';
        return response(res, 200,
            `<h1>TimeWhere MCP</h1><p>${name}</p>${renewal}<form action="${interactionPath}" method="post"><button>${
                interaction.prompt.name === 'login' ? '使用 Google 测试账号登录' : '同意授权'
            }</button></form>`, ' ' + (interaction.prompt.name === 'login' ? 'https://accounts.google.com' :
                new URL(clientId === CODEX_CLIENT ? options.codexRedirect : options.manageRedirect).origin));
    };
    provider.on('server_error', () => console.error('TimeWhere issuer protocol error'));
    return createServer((req, res) => {
        const url = new URL(req.url ?? '/', origin);
        if (req.method === 'GET' && url.pathname === '/healthz') {
            res.writeHead(200, { 'Cache-Control': 'no-store' });
            return res.end('ok');
        }
        if (url.pathname === interactionPath) {
            void handleInteraction(req, res, url).catch(error => {
                issuerFailure('interaction_state', error);
                if (!res.headersSent) response(res, 400, '<h1>授权未完成，请重新开始</h1>');
                else res.end();
            });
            return;
        }
        if (req.method === 'GET' && url.pathname === '/auth' && addCodexConsentPrompt(url)) {
            req.url = url.pathname + url.search;
        }
        return callback(req, res);
    });
}
