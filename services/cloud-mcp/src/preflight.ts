import { pathToFileURL } from 'node:url';
import { importJWK } from 'jose';
import { z } from 'zod';

const metadata = z.object({
    issuer: z.string(),
    authorization_endpoint: z.string(),
    token_endpoint: z.string(),
    jwks_uri: z.string(),
    response_types_supported: z.array(z.string()),
    grant_types_supported: z.array(z.string()).optional(),
    code_challenge_methods_supported: z.array(z.string()),
    scopes_supported: z.array(z.string()).optional()
});

function assert(condition: unknown, reason: string): asserts condition {
    if (!condition) throw new Error(reason);
}

function httpsUrl(input: string, reason: string) {
    let url: URL;
    try {
        url = new URL(input);
    } catch {
        throw new Error(reason);
    }
    assert(url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search, reason);
    return url;
}

export function metadataLocations(issuer: URL) {
    const path = issuer.pathname === '/' ? '' : issuer.pathname;
    return [
        `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
        `${issuer.origin}/.well-known/openid-configuration${path}`,
        `${issuer.origin}${path.replace(/\/$/, '')}/.well-known/openid-configuration`
    ].filter((url, index, urls) => urls.indexOf(url) === index);
}

export async function inspectIssuer(issuer: string, jwksUrl: string, request = fetch) {
    const issuerUrl = httpsUrl(issuer, 'invalid_issuer_url');
    const jwks = httpsUrl(jwksUrl, 'invalid_jwks_url');
    const get = (url: string) => request(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000) });
    let document: z.infer<typeof metadata> | undefined;
    for (const location of metadataLocations(issuerUrl)) {
        const response = await get(location);
        if (response.status === 404 || response.status === 410) continue;
        assert(response.ok, 'issuer_metadata_unavailable');
        const parsed = metadata.safeParse(await response.json());
        assert(parsed.success, 'issuer_metadata_invalid');
        document = parsed.data;
        break;
    }
    assert(document, 'issuer_metadata_missing');
    assert(document.issuer === issuer, 'issuer_mismatch');
    httpsUrl(document.authorization_endpoint, 'invalid_authorization_endpoint');
    httpsUrl(document.token_endpoint, 'invalid_token_endpoint');
    assert(document.jwks_uri === jwks.href, 'jwks_uri_mismatch');
    assert(document.response_types_supported.includes('code') &&
        (!document.grant_types_supported || document.grant_types_supported.includes('authorization_code')) &&
        document.code_challenge_methods_supported.includes('S256'), 'authorization_code_pkce_unavailable');
    assert(!document.scopes_supported || document.scopes_supported.includes('tasks.read'), 'read_scope_not_advertised');
    const publishedKeys = await get(jwks.href);
    assert(publishedKeys.ok, 'jwks_unavailable');
    const keys = z.object({ keys: z.array(z.looseObject({
        kty: z.string(), alg: z.string().optional(), use: z.string().optional()
    })).max(100) }).safeParse(await publishedKeys.json());
    assert(keys.success, 'jwks_invalid');
    const candidates = keys.data.keys.filter(key => key.d === undefined &&
        (key.use === 'sig' || !key.use) && ((key.kty === 'RSA' && (!key.alg || key.alg === 'RS256')) ||
            (key.kty === 'EC' && key.crv === 'P-256' && (!key.alg || key.alg === 'ES256'))));
    let usable = false;
    for (const key of candidates) {
        try {
            await importJWK(key, key.kty === 'RSA' ? 'RS256' : 'ES256');
            usable = true;
            break;
        } catch {
            continue;
        }
    }
    assert(usable, 'no_compatible_signing_key');
    return { issuer_metadata: true, authorization_code_pkce: true, jwks_compatible: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        console.log(JSON.stringify(await inspectIssuer(
            process.env.TIMEWHERE_MCP_ISSUER ?? '', process.env.TIMEWHERE_MCP_JWKS_URL ?? ''
        )));
    } catch (error) {
        const reason = error instanceof Error && /^[a-z_]{1,60}$/.test(error.message)
            ? error.message : 'issuer_check_failed';
        console.error(JSON.stringify({ status: 'failed', reason }));
        process.exitCode = 1;
    }
}
