export class ServiceError extends Error {
    constructor(readonly reason: string) {
        super(reason);
    }
}

export interface Caller {
    subject: string;
    clientId: string;
    scopes: readonly string[];
}

export interface DriveBinding {
    googleSubject: string;
    encryptedRefreshToken: string;
    fileId: string;
}

export interface Space {
    id: string;
    alias: string;
    timezone: string;
    ownerSubject: string;
    grants: { clientId: string; scopes: string[] }[];
    generation: number;
    googleSubject?: string;
    binding?: DriveBinding;
}

export interface ConnectionAttempt {
    spaceId: string;
    ownerSubject: string;
    clientId: string;
    generation: number;
    verifier: string;
    expiresAt: number;
}

export interface Store {
    getSpace(id: string): Promise<Space | null>;
    listOwnedSpaces(subject: string): Promise<Space[]>;
    saveAttempt(key: string, attempt: ConnectionAttempt): Promise<void>;
    consumeAttempt(key: string): Promise<ConnectionAttempt | null>;
    connect(attempt: ConnectionAttempt, binding: DriveBinding): Promise<void>;
    disconnect(caller: Caller, id: string): Promise<void>;
}

export interface CredentialVault {
    encrypt(spaceId: string, token: string): Promise<string>;
    decrypt(spaceId: string, ciphertext: string): Promise<string>;
}

export const scopes = ['tasks.read', 'tasks.notes.read', 'access.manage'] as const;
export const spaceIdSchemaPattern = /^[A-Za-z0-9_-]{1,100}$/;

export function permissions(space: Space, caller: Caller): string[] {
    if (space.ownerSubject !== caller.subject) return [];
    const grant = space.grants.find(item => item.clientId === caller.clientId);
    return scopes.filter(scope => grant?.scopes.includes(scope) && caller.scopes.includes(scope));
}

export function requireSpace(space: Space | null, caller: Caller, scope: string): Space {
    if (!space || !permissions(space, caller).includes(scope)) throw new ServiceError('access_denied');
    return space;
}
