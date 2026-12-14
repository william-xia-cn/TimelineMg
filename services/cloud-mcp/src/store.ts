import { Firestore } from '@google-cloud/firestore';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { z } from 'zod';
import { permissions, ServiceError, type Caller, type ConnectionAttempt, type CredentialVault, type DriveBinding, type Space, type Store } from './types.js';

const firestoreSpace = z.object({
    alias: z.string().min(1).max(100),
    timezone: z.string().min(1).max(64),
    ownerSubject: z.string().min(1),
    grants: z.array(z.object({ clientId: z.string().min(1), scopes: z.array(z.string()) })),
    generation: z.number().int().nonnegative(),
    googleSubject: z.string().min(1).optional(),
    binding: z.object({
        googleSubject: z.string().min(1),
        encryptedRefreshToken: z.string().min(1),
        fileId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)
    }).optional()
});

function parseSpace(id: string, data: unknown): Space {
    const parsed = firestoreSpace.safeParse(data);
    if (!parsed.success) throw new ServiceError('invalid_space_configuration');
    if (parsed.data.binding && parsed.data.googleSubject !== parsed.data.binding.googleSubject) {
        throw new ServiceError('invalid_space_configuration');
    }
    return { ...parsed.data, id };
}

const attemptSchema = z.object({
    spaceId: z.string(), ownerSubject: z.string(), clientId: z.string(), generation: z.number().int(),
    verifier: z.string(), expiresAt: z.number()
});

export function assertAttemptOwner(space: Space, attempt: ConnectionAttempt) {
    const caller = { subject: attempt.ownerSubject, clientId: attempt.clientId, scopes: ['access.manage'] };
    if (space.generation !== attempt.generation || !permissions(space, caller).includes('access.manage')) {
        throw new ServiceError('connection_attempt_expired');
    }
}

export class FirestoreStore implements Store {
    constructor(private readonly db: Firestore) {}

    private spaces() {
        return this.db.collection('timewhereMcpSpaces');
    }

    private attempts() {
        return this.db.collection('timewhereMcpGoogleAttempts');
    }

    async getSpace(id: string): Promise<Space | null> {
        const row = await this.spaces().doc(id).get();
        return row.exists ? parseSpace(id, row.data()) : null;
    }

    async listOwnedSpaces(subject: string): Promise<Space[]> {
        const rows = await this.spaces().where('ownerSubject', '==', subject).get();
        return rows.docs.map(row => parseSpace(row.id, row.data()));
    }

    async saveAttempt(key: string, attempt: ConnectionAttempt): Promise<void> {
        await this.attempts().doc(key).create({ ...attempt, deleteAt: new Date(attempt.expiresAt) });
    }

    async consumeAttempt(key: string): Promise<ConnectionAttempt | null> {
        const ref = this.attempts().doc(key);
        return this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (!row.exists) return null;
            const attempt = attemptSchema.parse(row.data());
            tx.delete(ref);
            return attempt;
        });
    }

    async connect(attempt: ConnectionAttempt, binding: DriveBinding): Promise<void> {
        const ref = this.spaces().doc(attempt.spaceId);
        await this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (!row.exists) throw new ServiceError('connection_attempt_expired');
            const space = parseSpace(row.id, row.data());
            assertAttemptOwner(space, attempt);
            if (space.googleSubject && space.googleSubject !== binding.googleSubject) {
                throw new ServiceError('google_account_mismatch');
            }
            if (space.binding && space.binding.fileId !== binding.fileId) {
                throw new ServiceError('sync_document_binding_changed');
            }
            tx.update(ref, {
                googleSubject: binding.googleSubject, binding, generation: space.generation + 1
            });
        });
    }

    async disconnect(caller: Caller, id: string): Promise<void> {
        const ref = this.spaces().doc(id);
        await this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (!row.exists) throw new ServiceError('access_denied');
            const space = parseSpace(id, row.data());
            if (!permissions(space, caller).includes('access.manage')) throw new ServiceError('access_denied');
            const { binding: _binding, id: _id, ...remaining } = space;
            tx.set(ref, { ...remaining, generation: space.generation + 1 });
        });
    }

    async provision(space: Pick<Space, 'id' | 'alias' | 'timezone' | 'ownerSubject' | 'grants'>): Promise<void> {
        const { id, ...config } = space;
        const ref = this.spaces().doc(id);
        await this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (!row.exists) {
                tx.create(ref, { ...config, generation: 0 });
                return;
            }
            const current = parseSpace(id, row.data());
            if (current.ownerSubject !== config.ownerSubject) throw new ServiceError('space_owner_mismatch');
            tx.update(ref, { ...config, generation: current.generation + 1 });
        });
    }

    async ensurePilot(space: Pick<Space, 'id' | 'alias' | 'timezone' | 'ownerSubject' | 'grants'> & { googleSubject: string }): Promise<void> {
        const { id, ...config } = space;
        const ref = this.spaces().doc(id);
        await this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (!row.exists) {
                tx.create(ref, { ...config, generation: 0 });
                return;
            }
            const current = parseSpace(row.id, row.data());
            if (current.ownerSubject !== config.ownerSubject ||
                (current.googleSubject && current.googleSubject !== config.googleSubject)) {
                throw new ServiceError('space_owner_mismatch');
            }
            if (!current.googleSubject) tx.update(ref, { googleSubject: config.googleSubject });
        });
    }
}

export class KmsVault implements CredentialVault {
    constructor(private readonly kms: KeyManagementServiceClient, private readonly keyName: string) {}

    async encrypt(spaceId: string, token: string): Promise<string> {
        const [result] = await this.kms.encrypt({
            name: this.keyName,
            plaintext: Buffer.from(token),
            additionalAuthenticatedData: Buffer.from(spaceId)
        });
        if (!result.ciphertext?.length) throw new ServiceError('credential_storage_unavailable');
        return typeof result.ciphertext === 'string'
            ? result.ciphertext : Buffer.from(result.ciphertext).toString('base64');
    }

    async decrypt(spaceId: string, ciphertext: string): Promise<string> {
        const [result] = await this.kms.decrypt({
            name: this.keyName,
            ciphertext: Buffer.from(ciphertext, 'base64'),
            additionalAuthenticatedData: Buffer.from(spaceId)
        });
        if (!result.plaintext?.length) throw new ServiceError('credential_storage_unavailable');
        const bytes = typeof result.plaintext === 'string'
            ? Buffer.from(result.plaintext, 'base64') : Buffer.from(result.plaintext);
        return bytes.toString('utf8');
    }
}
