import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair } from 'jose';
import { inspectIssuer, metadataLocations } from '../src/preflight.js';

const issuer = 'https://auth.example.invalid/realm';
const jwks = `${issuer}/keys`;
const { publicKey } = await generateKeyPair('RS256');
const rsa = await exportJWK(publicKey);
const valid = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: jwks,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['tasks.read']
};

test('preflight finds OIDC discovery for a path issuer and checks a real signing key', async () => {
    const calls: string[] = [];
    const result = await inspectIssuer(issuer, jwks, async (input, init) => {
        const url = String(input);
        assert.equal(init?.method, 'GET');
        assert.equal(init?.redirect, 'error');
        calls.push(url);
        if (url === jwks) return Response.json({ keys: [{ ...rsa, alg: 'RS256', use: 'sig' }] });
        if (url === `${issuer}/.well-known/openid-configuration`) return Response.json(valid);
        return new Response(null, { status: 404 });
    });
    assert.deepEqual(calls, [...metadataLocations(new URL(issuer)), jwks]);
    assert.deepEqual(result, { issuer_metadata: true, authorization_code_pkce: true, jwks_compatible: true });
});

test('preflight rejects issuer mismatch, missing PKCE and incompatible or incomplete keys', async () => {
    for (const [manifest, key, failure] of [
        [{ ...valid, issuer: 'https://other.example.invalid' }, rsa, 'issuer_mismatch'],
        [{ ...valid, code_challenge_methods_supported: ['plain'] }, rsa, 'authorization_code_pkce_unavailable'],
        [valid, { kty: 'RSA', alg: 'RS256' }, 'no_compatible_signing_key'],
        [valid, { ...rsa, use: 'enc' }, 'no_compatible_signing_key']
    ] as const) {
        await assert.rejects(inspectIssuer(issuer, jwks, async input => Response.json(
            String(input) === jwks ? { keys: [key] } : manifest
        )), { message: failure });
    }
});
