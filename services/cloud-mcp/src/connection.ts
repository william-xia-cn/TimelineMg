import { createHash, randomBytes } from 'node:crypto';
import { Google } from './google.js';
import { assertAttemptOwner } from './store.js';
import { requireSpace, ServiceError, type Caller, type CredentialVault, type Store } from './types.js';
import { pilotFlowTtlSeconds } from './pilot-config.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');

export class Connections {
    constructor(private readonly store: Store, private readonly google: Google, private readonly vault: CredentialVault) {}

    async start(caller: Caller, spaceId: string, options?: { useOwnerHint: boolean }) {
        const space = requireSpace(await this.store.getSpace(spaceId), caller, 'access.manage');
        const hint = options?.useOwnerHint ? space.googleSubject : undefined;
        if (options?.useOwnerHint && (!hint || space.ownerSubject !== 'google:' + sha256(hint))) {
            throw new ServiceError('google_account_mismatch');
        }
        const state = randomBytes(32).toString('base64url');
        const browserSecret = randomBytes(32).toString('base64url');
        const verifier = randomBytes(48).toString('base64url');
        await this.store.saveAttempt(sha256(state + browserSecret), {
            spaceId,
            ownerSubject: caller.subject,
            clientId: caller.clientId,
            generation: space.generation,
            verifier,
            expiresAt: Date.now() + (options?.useOwnerHint ? pilotFlowTtlSeconds : 600) * 1000
        });
        return { authorizationUrl: this.google.authorizationUrl(state, sha256(verifier), hint), browserSecret };
    }

    async finish(state: string, browserSecret: string, code: string | null) {
        if (!/^[A-Za-z0-9_-]{43}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(browserSecret)) {
            throw new ServiceError('connection_attempt_expired');
        }
        const attempt = await this.store.consumeAttempt(sha256(state + browserSecret));
        if (!attempt || attempt.expiresAt <= Date.now()) throw new ServiceError('connection_attempt_expired');
        const space = await this.store.getSpace(attempt.spaceId);
        if (!space) throw new ServiceError('connection_attempt_expired');
        assertAttemptOwner(space, attempt);
        if (!code) throw new ServiceError('google_consent_cancelled');
        const authorization = await this.google.exchange(code, attempt.verifier);
        if (space.ownerSubject.startsWith('google:') && space.ownerSubject !== 'google:' + sha256(authorization.googleSubject)) {
            throw new ServiceError('google_account_mismatch');
        }
        if (space.googleSubject && space.googleSubject !== authorization.googleSubject) {
            throw new ServiceError('google_account_mismatch');
        }
        const file = await this.google.findSyncFile(authorization.accessToken);
        if (space.binding && space.binding.fileId !== file.id) {
            throw new ServiceError('sync_document_binding_changed');
        }
        await this.store.connect(attempt, {
            googleSubject: authorization.googleSubject,
            encryptedRefreshToken: await this.vault.encrypt(space.id, authorization.refreshToken),
            fileId: file.id
        });
    }
}
