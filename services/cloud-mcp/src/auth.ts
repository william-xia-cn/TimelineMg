import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { Caller } from './types.js';

export type VerifyCaller = (token: string) => Promise<Caller | null>;

export function jwtVerifier(config: { issuer: string; jwksUrl: string; audience: string }): VerifyCaller {
    const jwks = createRemoteJWKSet(new URL(config.jwksUrl), { timeoutDuration: 5000 });
    return async token => {
        try {
            const { payload } = await jwtVerify(token, jwks, {
                issuer: config.issuer,
                audience: config.audience,
                algorithms: ['RS256', 'ES256'],
                typ: 'at+jwt',
                requiredClaims: ['sub', 'exp', 'iat', 'client_id']
            });
            // Require the MCP resource as the only audience on this access token.
            if (!(payload.aud === config.audience ||
                (Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === config.audience)) ||
                !payload.sub || typeof payload.client_id !== 'string' || !payload.client_id ||
                typeof payload.scope !== 'string') return null;
            return {
                subject: payload.sub,
                clientId: payload.client_id,
                scopes: payload.scope.split(/\s+/).filter(Boolean)
            };
        } catch {
            return null;
        }
    };
}
