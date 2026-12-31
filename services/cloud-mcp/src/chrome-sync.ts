import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { z } from 'zod';
import type { Google } from './google.js';
import { CODEX_CLIENT } from './issuer.js';
import { pilotSpaceId } from './pilot-config.js';
import type { PilotWriteGrant } from './pilot-write-config.js';
import { authorizeWrite, decode, syncHash, watchScope } from './task-writes.js';
import { snapshotDigest } from './tasks.js';
import { ServiceError, type CredentialVault, type Store } from './types.js';
import { FirestoreWriteJournal } from './write-journal.js';
import { digest, recoverySchema, watchedFields } from './write-protection.js';

const hash = z.string().regex(/^[\w-]{43}$/);
const device = z.string().regex(/^[\w-]{1,128}$/).refine(id => !Object.hasOwn(Object.prototype, id));
const enrollment = z.strictObject({
    space: pilotSpaceId, device, extension: z.string().regex(/^[a-p]{32}$/), generation: z.number().int().nonnegative(),
    publicKey: z.string().regex(/^[\w-]{100,180}$/)
});
const table = z.enum(['plans', 'buckets', 'labels', 'tasks', 'containers', 'events', 'habits', 'daily_journals', 'settings']);
const selected = new Set(['matrixview_subject_mappings', 'managebac_subject_mappings', 'managebac_ics_config',
    'appearance_background', 'appearance_avatar', 'theme', 'start_week_on', 'default_duration', 'default_priority']);
const common = { table, id: z.string().min(1).max(256) };
const delta = z.strictObject({
    base: hash, file: hash, owner: hash, device, stamp: z.iso.datetime(), seen: z.iso.datetime(),
    put: z.array(z.strictObject({ ...common, record: z.record(z.string(), z.unknown()), updated_at: z.string().max(80) })),
    remove: z.array(z.strictObject({ ...common, deleted_at: z.iso.datetime(), last_synced_hash: z.string().max(128).nullable() }))
});
const request = z.strictObject({ key: hash, time: z.number().int(), signature: z.string().regex(/^[\w-]{86}$/), delta });
type Dependencies = {
    grants: ReadonlyMap<string, PilotWriteGrant>; journal: FirestoreWriteJournal;
    store: Store; vault: CredentialVault;
    google: Pick<Google, 'refresh' | 'syncFileContent' | 'findSyncFile' | 'downloadSyncFile' | 'replaceBoundSyncFile'>;
};

function conflict(): never { throw new ServiceError('snapshot_conflict'); }
function denied(): never { throw new ServiceError('access_denied'); }
function invalid(): never { throw new ServiceError('invalid_delta'); }

// Chrome has its own device grant. Its signature is not a Codex credential.
// Reuse the service's binding checks and require the original write switch too.
export class ChromeSync {
    private readonly devices = new Map<string, z.infer<typeof enrollment>>();
    constructor(private readonly deps: Dependencies, config: unknown, private readonly origin: string) {
        const registered = new Set<string>();
        for (const item of z.array(enrollment).parse(config)) {
            const slot = [item.space, item.generation, item.device].join(':');
            if (registered.has(slot) || item.device === 'cloud-mcp') denied();
            registered.add(slot);
            const bytes = Buffer.from(item.publicKey, 'base64url');
            const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
            const id = snapshotDigest(bytes);
            if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || this.devices.has(id) ||
                !key.export({ type: 'spki', format: 'der' }).equals(bytes) || !deps.grants.has(item.space)) denied();
            this.devices.set(id, item);
        }
    }

    accepts(origin: string | undefined) {
        return [...this.devices.values()].some(item => origin === 'chrome-extension://' + item.extension);
    }

    private async binding(id: string) {
        const { grants, store } = this.deps;
        const grant = grants.get(id);
        if (!grant) return denied();
        const { space, binding } = await authorizeWrite(grants, store,
            { clientId: CODEX_CLIENT, subject: grant.subject, scopes: ['tasks.read'] }, id);
        if (![...this.devices.values()].some(d => d.space === id && d.generation === space.generation)) denied();
        return { binding, generation: space.generation, scope: watchScope(space) };
    }

    private async reader(id: string, scope: string) {
        const { vault, google } = this.deps;
        const bound = await this.binding(id);
        if (bound.scope !== scope) denied();
        const access = await google.refresh(await vault.decrypt(id, bound.binding.encryptedRefreshToken));
        const file = bound.binding.fileId;
        if ((await google.findSyncFile(access)).id !== file) denied();
        return { file, access, read: () => google.downloadSyncFile(file, access) };
    }

    // Never retry an upload during recovery. A worker may have died immediately
    // after dispatch. Only the exact post-image of this binding can close it.
    async recover(id: string) {
        if (![...this.devices.values()].some(item => item.space === id)) return;
        const { journal, vault } = this.deps;
        const pending = await journal.outstanding(id);
        if (!pending) return;
        const { scope } = await this.binding(id);
        const { key, evidence } = pending;
        if (evidence.scope !== scope) denied();
        const reader = await this.reader(id, scope);
        const bytes = await reader.read();
        if (snapshotDigest(bytes) !== evidence.after) throw new ServiceError('write_busy');
        const doc = decode(bytes);
        if ((await this.binding(id)).scope !== scope) denied();
        if (evidence.recovery === 'chrome-v1') {
            await journal.completeChrome(id, key, evidence);
        } else {
            const op = recoverySchema.parse(JSON.parse(await vault.decrypt('task-write:' + id + ':' + key, evidence.recovery)));
            if (typeof doc.cloud_updated_at !== 'string' || !Number.isFinite(Date.parse(doc.cloud_updated_at))) invalid();
            await journal.complete(id, key, { status: 'ok', space_id: id, task_id: op.taskId,
                snapshot_version: evidence.after, cloud_updated_at: doc.cloud_updated_at }, evidence,
            { confirmation: 'snapshot', fields: watchedFields(op), scope, target: digest([scope, op.taskId]) });
        }
    }

    async verifySubmission(origin: string, body: unknown) {
        const parsed = request.safeParse(body);
        if (!parsed.success) return invalid();
        const { key: deviceKey, time, signature, delta: changes } = parsed.data;
        const device = this.devices.get(deviceKey);
        if (!device || changes.device !== device.device || origin !== 'chrome-extension://' + device.extension ||
            Math.abs(Date.now() - time) > 120_000) return denied();
        const fingerprint = digest(changes);
        const message = JSON.stringify(['timewhere-sync-1', this.origin, origin, deviceKey, time, fingerprint]);
        if (!verify('sha256', Buffer.from(message), { key: Buffer.from(device.publicKey, 'base64url'),
            type: 'spki', format: 'der', dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))) return denied();
        const id = device.space;
        const { binding, generation, scope } = await this.binding(id);
        if (generation !== device.generation || changes.file !== snapshotDigest(binding.fileId) ||
            changes.owner !== snapshotDigest(binding.googleSubject)) denied();
        return { id, scope, deviceKey, fingerprint, changes };
    }

    async submit(origin: string, body: unknown) {
        const { id, scope, deviceKey, fingerprint, changes } = await this.verifySubmission(origin, body);
        const { journal, google } = this.deps;
        await this.recover(id);
        const key = digest(['chrome-v1', scope, deviceKey, fingerprint]);
        const attempt = randomUUID();
        const replay = await journal.acquire(id, key, fingerprint, undefined, attempt);
        if (replay) {
            if (replay.recovery !== 'chrome-v1') denied();
            const reader = await this.reader(id, scope);
            if (snapshotDigest(await reader.read()) !== replay.receipt.snapshot_version || (await this.binding(id)).scope !== scope) conflict();
            return { status: 'verified', replayed: true };
        }
        let pending = false;
        try {
            const { file, access, read } = await this.reader(id, scope);
            const base = await google.syncFileContent(file, access);
            const original = await read();
            if (createHash('md5').update(original).digest('hex') !== base.checksum) conflict();
            const doc = decode(original);
            if (digest(doc) !== changes.base) conflict();
            applyDelta(doc, changes);
            const bytes = Buffer.from(JSON.stringify(doc));
            if (bytes.length > 16 * 1024 * 1024) invalid();
            const evidence = { attempt, scope, before: snapshotDigest(original), after: snapshotDigest(bytes), recovery: 'chrome-v1' };
            if (evidence.before === evidence.after) invalid();
            const head = await google.syncFileContent(file, access);
            if (head.revision !== base.revision || head.checksum !== base.checksum) conflict();
            if ((await this.binding(id)).scope !== scope) denied();
            pending = true;
            await journal.prepare(id, key, evidence);
            try {
                await google.replaceBoundSyncFile(file, access, bytes);
            } catch { /* Even a timeout may have committed. Check once, never resend. */ }
            if (!(await read()).equals(bytes) || (await this.binding(id)).scope !== scope) {
                throw new ServiceError('write_review_required');
            }
            await journal.completeChrome(id, key, evidence);
            return { status: 'verified', replayed: false };
        } catch (error) {
            if (pending) throw new ServiceError('write_review_required');
            await journal.cancel(id, key, attempt);
            throw error;
        }
    }
}

function applyDelta(doc: ReturnType<typeof decode>, changes: z.infer<typeof delta>) {
    const keys = new Set<string>();
    const check = (entry: { table: string; id: string }) => {
        const key = entry.table + ':' + entry.id;
        if (keys.has(key) || (entry.table === 'settings' && !selected.has(entry.id))) invalid();
        keys.add(key);
        return key;
    };
    for (const item of changes.put) {
        const key = check(item);
        const { table, id, record } = item;
        const actual = table === 'settings' ? record.key : table === 'daily_journals' ? record.date : record.id;
        if (!['string', 'number'].includes(typeof actual) || String(actual) !== id) invalid();
        if (Object.hasOwn(doc.tombstones, key)) conflict();
        const hash = syncHash(record);
        doc.entities[key] = { key, table, id, record, updated_at: item.updated_at, source_device_id: changes.device,
            hash, last_synced_hash: hash, dirty: false };
    }
    for (const item of changes.remove) {
        const key = check(item);
        if (Object.hasOwn(doc.tombstones, key)) conflict();
        delete doc.entities[key];
        doc.tombstones[key] = { ...item, source_device_id: changes.device };
    }
    if (!keys.size) invalid();
    const devices = z.record(z.string(), z.unknown()).parse(doc.devices ?? {});
    doc.devices = { ...devices, [changes.device]: { device_id: changes.device, last_seen_at: changes.seen } };
    doc.cloud_updated_at = changes.stamp;
    doc.manifest = { entity_count: Object.keys(doc.entities).length, tombstone_count: Object.keys(doc.tombstones).length,
        updated_at: changes.stamp };
}
