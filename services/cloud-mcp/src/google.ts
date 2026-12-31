import { ServiceError } from './types.js';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const OAUTH_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3/';
const SYNC_NAME = 'timewhere-sync-v1.json';
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

export interface GoogleOptions {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
}

interface DriveFile {
    id: string;
    name: string;
    modifiedTime?: string;
}

function boundId(id: string): string {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new ServiceError('sync_document_binding_changed');
    return id;
}

function asObject(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ServiceError('upstream_invalid_response');
    return value as Record<string, unknown>;
}

function parseResponse(bytes: Buffer): Record<string, unknown> {
    try {
        return asObject(JSON.parse(bytes.toString('utf8')));
    } catch {
        throw new ServiceError('upstream_invalid_response');
    }
}

async function readBody(response: Response): Promise<Buffer> {
    const stream = response.body?.getReader();
    if (!stream) throw new ServiceError('upstream_invalid_response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { value, done } = await stream.read();
            if (done) return Buffer.concat(chunks, size);
            size += value.byteLength;
            if (size > MAX_DOCUMENT_BYTES) throw new ServiceError('upstream_response_too_large');
            chunks.push(value);
        }
    } finally {
        await stream.cancel().catch(() => {});
        stream.releaseLock();
    }
}

export class Google {
    constructor(private readonly config: GoogleOptions) {}

    authorizationUrl(state: string, challenge: string, ownerHint?: string): string {
        const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        url.search = new URLSearchParams({
            client_id: this.config.clientId,
            redirect_uri: this.config.redirectUri,
            response_type: 'code',
            scope: `openid ${DRIVE_SCOPE}`,
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            access_type: 'offline',
            prompt: ownerHint ? 'consent' : 'select_account consent',
            ...(ownerHint ? { login_hint: ownerHint } : {})
        }).toString();
        return url.href;
    }

    private async request(url: URL | string, init: RequestInit): Promise<{ status: number; body: Buffer }> {
        const timeout = AbortSignal.timeout(this.config.timeoutMs ?? 15000);
        const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
        try {
            const response = await (this.config.fetch ?? fetch)(url, { ...init, signal, redirect: 'error' });
            return { status: response.status, body: await readBody(response) };
        } catch (error) {
            if (error instanceof ServiceError) throw error;
            throw new ServiceError(signal.aborted ? 'upstream_timeout' : 'upstream_unavailable');
        }
    }

    private async token(params: Record<string, string>): Promise<Record<string, unknown>> {
        const { status, body } = await this.request(OAUTH_TOKEN_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: this.config.clientId,
                client_secret: this.config.clientSecret,
                ...params
            })
        });
        let parsed: Record<string, unknown>;
        try {
            parsed = parseResponse(body);
        } catch {
            throw new ServiceError('google_oauth_unavailable');
        }
        if (parsed.error === 'invalid_grant') throw new ServiceError('reauthorization_required');
        if (status !== 200 || typeof parsed.access_token !== 'string' || !parsed.access_token) {
            throw new ServiceError('google_oauth_unavailable');
        }
        return parsed;
    }

    async exchange(code: string, verifier: string): Promise<{ accessToken: string; refreshToken: string; googleSubject: string }> {
        const tokens = await this.token({
            grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: this.config.redirectUri
        });
        if (typeof tokens.refresh_token !== 'string' || !tokens.refresh_token ||
            typeof tokens.scope !== 'string' || !tokens.scope.split(/\s+/).includes(DRIVE_SCOPE)) {
            throw new ServiceError('google_consent_incomplete');
        }
        const accessToken = tokens.access_token as string;
        const { status, body } = await this.request('https://openidconnect.googleapis.com/v1/userinfo', {
            method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }
        });
        const identity = status === 200 ? parseResponse(body) : {};
        if (typeof identity.sub !== 'string' || !identity.sub) throw new ServiceError('google_identity_unavailable');
        return { accessToken, refreshToken: tokens.refresh_token, googleSubject: identity.sub };
    }

    async refresh(refreshToken: string): Promise<string> {
        const reply = await this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
        return reply.access_token as string;
    }

    private async drive(path: string, query: Record<string, string>, accessToken: string, signal?: AbortSignal): Promise<Buffer> {
        const url = new URL(path, DRIVE_BASE);
        url.search = new URLSearchParams(query).toString();
        const { status, body } = await this.request(url, {
            method: 'GET', signal,
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (status === 401) throw new ServiceError('reauthorization_required');
        if (status === 404) throw new ServiceError('sync_document_missing');
        if (status === 429 || status >= 500) throw new ServiceError('drive_unavailable');
        if (status !== 200) throw new ServiceError('drive_read_denied');
        return body;
    }

    async findSyncFile(accessToken: string): Promise<DriveFile> {
        let found: DriveFile | undefined;
        let pageToken = '';
        for (let page = 0; page < 10; page += 1) {
            const body = await this.drive('files', {
                spaces: 'appDataFolder',
                q: `name = '${SYNC_NAME}' and 'appDataFolder' in parents and trashed = false`,
                fields: 'nextPageToken,files(id,name,modifiedTime)',
                pageSize: '100',
                ...(pageToken ? { pageToken } : {})
            }, accessToken);
            const result = parseResponse(body);
            if (!Array.isArray(result.files)) throw new ServiceError('upstream_invalid_response');
            for (const item of result.files) {
                const file = asObject(item);
                if (file.name !== SYNC_NAME || typeof file.id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(file.id)) {
                    throw new ServiceError('upstream_invalid_response');
                }
                if (found) throw new ServiceError('ambiguous_sync_document');
                found = {
                    id: file.id,
                    name: SYNC_NAME,
                    modifiedTime: typeof file.modifiedTime === 'string' ? file.modifiedTime : undefined
                };
            }
            if (!result.nextPageToken) {
                if (!found) throw new ServiceError('sync_document_missing');
                return found;
            }
            if (typeof result.nextPageToken !== 'string' || result.nextPageToken === pageToken) {
                throw new ServiceError('upstream_invalid_response');
            }
            pageToken = result.nextPageToken;
        }
        throw new ServiceError('drive_listing_incomplete');
    }

    downloadSyncFile(fileId: string, accessToken: string, signal?: AbortSignal): Promise<Buffer> {
        return this.drive(`files/${boundId(fileId)}`, { alt: 'media' }, accessToken, signal);
    }

    async syncFileContent(fileId: string, accessToken: string): Promise<{ revision: string; checksum: string }> {
        const result = parseResponse(await this.drive(`files/${boundId(fileId)}`, {
            fields: 'id,headRevisionId,md5Checksum,trashed,spaces'
        }, accessToken));
        if (result.id !== fileId || result.trashed !== false || !Array.isArray(result.spaces) ||
            !result.spaces.includes('appDataFolder') || typeof result.headRevisionId !== 'string' || !result.headRevisionId ||
            typeof result.md5Checksum !== 'string' || !/^[a-f0-9]{32}$/.test(result.md5Checksum)) {
            throw new ServiceError('sync_document_binding_changed');
        }
        return { revision: result.headRevisionId, checksum: result.md5Checksum };
    }

    async replaceBoundSyncFile(fileId: string, accessToken: string, bytes: Buffer): Promise<string | undefined> {
        if (bytes.length > MAX_DOCUMENT_BYTES) throw new ServiceError('upstream_response_too_large');
        const { status, body } = await this.request(`https://www.googleapis.com/upload/drive/v3/files/${boundId(fileId)}?uploadType=media&fields=id,headRevisionId`, {
            method: 'PATCH', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: new Uint8Array(bytes)
        });
        if (status === 429 || status >= 500) throw new ServiceError('drive_unavailable');
        if (status !== 200) throw new ServiceError('drive_write_unverified');
        // Optional provenance, never a reason to repeat an acknowledged upload.
        try {
            const result = parseResponse(body);
            if (result.id === fileId && typeof result.headRevisionId === 'string') return result.headRevisionId;
        } catch { /* Confirmation still requires downloading the current content. */ }
    }
}
