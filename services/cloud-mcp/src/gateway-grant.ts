import { ServiceError } from './types.js';

export const renewalPolicy = 'offline-v1';

// Only explicit admin migration can convert an unexpired legacy grant.
export async function refreshGatewayGrant(
    grant: { subject?: unknown; sealed?: unknown; expires?: unknown; renewal?: unknown } | undefined,
    subject: string, googleSubject: string,
    refresh: (sealed: string) => Promise<string>,
    identify: (token: string) => Promise<unknown>,
    migrate?: () => Promise<void>,
    now = Date.now
) {
    if (!grant || grant.subject !== subject || typeof grant.sealed !== 'string' || !grant.sealed ||
        !subject || !googleSubject) throw new ServiceError('lab_consent_required');
    const renewable = grant.renewal === renewalPolicy && grant.expires === undefined;
    const legacy = () => grant.renewal === undefined && typeof grant.expires === 'number' &&
        Number.isFinite(grant.expires) && grant.expires > now();
    if (!renewable && !legacy()) throw new ServiceError('lab_consent_required');
    const token = await refresh(grant.sealed);
    if (await identify(token) !== googleSubject) throw new ServiceError('google_identity_unavailable');
    if (!renewable) {
        if (!legacy()) throw new ServiceError('lab_consent_required');
        if (migrate) await migrate();
    }
    return token;
}
