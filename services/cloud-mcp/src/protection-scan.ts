import { createHash } from 'node:crypto';
import { Firestore, FieldValue } from '@google-cloud/firestore';
import type { Google } from './google.js';
import { CODEX_CLIENT } from './issuer.js';
import type { PilotWriteGrant } from './pilot-write-config.js';
import { authorizeWrite, decode, taskTarget, watchScope } from './task-writes.js';
import { type CredentialVault, ServiceError, type Store } from './types.js';
import { writeLockTime } from './write-journal.js';
import { digest, inspect, recoverySchema, watchedFields, watchDelays, type Observation, type Watch } from './write-protection.js';

type Due = {
    key: string; recovery: string; watch: Watch; due: number; until: number; start: number;
    lastRevision?: string; lastState?: Observation;
};
type State = Observation | 'binding_changed' | 'expired' | 'check_failed';
type Result = { state: State; revision?: string; forced?: boolean };
type DriveReader = Pick<Google, 'refresh' | 'findSyncFile' | 'syncFileContent' | 'downloadSyncFile'>;
type Dependencies = {
    store: Store; google: DriveReader; vault: Pick<CredentialVault, 'decrypt'>;
    grants: ReadonlyMap<string, PilotWriteGrant>; db: Firestore;
};

function nextCheck(entry: Due, now: number) {
    const next = watchDelays.map(delay => entry.start + delay).find(at => at > now);
    return Math.min(entry.until, next ?? now + 3_600_000);
}

async function dueEntries(db: Firestore, id: string, now: number): Promise<Due[]> {
    const ops = db.collection('timewhereMcpWriteLocks').doc(id).collection('operations');
    const rows = await ops.where('nextVerifyAt', '<=', new Date(now)).orderBy('nextVerifyAt').limit(100).get();
    return rows.docs.map(row => {
        const watch = row.get('watch') as Watch;
        const due = writeLockTime(row.get('nextVerifyAt')), until = writeLockTime(row.get('protectedUntil'));
        const start = writeLockTime(row.get('verifiedAt'));
        if (row.get('status') !== 'verified' || !watch || !Array.isArray(watch.fields) ||
            !/^[\w-]{43}$/.test(watch.target) || !due || !until || !start) throw new ServiceError('invalid_write_evidence');
        return { key: row.id, recovery: row.get('recovery'), watch, due, until, start,
            lastRevision: row.get('lastRevision'), lastState: row.get('lastState') };
    });
}

// A scan can race a newer MCP write or another worker. Resolve ownership inside
// the transaction; no Drive or KMS call may run in a retried transaction.
async function record(db: Firestore, id: string, entry: Due, now: number,
    evaluate: (fields: string[]) => Result): Promise<State | undefined> {
    const root = db.collection('timewhereMcpWriteLocks').doc(id);
    const ref = root.collection('operations').doc(entry.key);
    const target = root.collection('targets').doc(entry.watch.target);
    return db.runTransaction(async tx => {
        const [row, current] = await tx.getAll(ref, target);
        if (row.get('status') !== 'verified' || writeLockTime(row.get('nextVerifyAt')) !== entry.due ||
            row.get('recovery') !== entry.recovery || digest(row.get('watch')) !== digest(entry.watch)) return;
        const owners = { ...current.get('owners') };
        const fields = entry.watch.fields.filter(field => owners[field] === entry.key);
        const { state, revision, forced }: Result = !current.exists ? { state: 'check_failed' }
            : fields.length ? evaluate(fields) : { state: 'superseded' };
        const done = now >= entry.until || state === 'superseded' || state === 'binding_changed';
        const next = state === 'check_failed' ? Math.min(entry.until, now + 60_000) : nextCheck(entry, now);
        // Bound history by the fixed set of observations. A later stale head must
        // not erase an observed deletion, divergent edit or explicit overwrite.
        const difference = !['expired', 'superseded', 'intact', 'binding_changed', 'check_failed'].includes(state);
        const firstSeen = { ...row.get('firstSeen') };
        if (revision && difference) firstSeen[state] ??= { revision, at: new Date(now) };
        if (revision && forced) firstSeen.forceUpload ??= { revision, at: new Date(now) };
        tx.update(ref, {
            nextVerifyAt: done ? FieldValue.delete() : new Date(next), checkedAt: new Date(now),
            ...(state !== 'expired' ? { lastState: state } : {}),
            ...(revision ? { lastRevision: revision } : {}),
            ...(done ? { watchEndedAt: new Date(now) } : {}),
            ...(difference ? { lastDifference: state, differenceAt: new Date(now) } : {}),
            ...(difference || forced ? { firstSeen } : {})
        });
        if (done && fields.length) {
            for (const field of fields) delete owners[field];
            if (Object.keys(owners).length) tx.set(target, { owners });
            else tx.delete(target);
        }
        return state;
    });
}

export async function scanSpace(deps: Dependencies, id: string, now = Date.now()) {
    const { db, grants, store, google, vault } = deps;
    const grant = grants.get(id);
    if (!grant) throw new ServiceError('access_denied');
    const due = await dueEntries(db, id, now);
    const counts: Partial<Record<State, number>> = {};
    if (!due.length) return counts;
    const caller = { subject: grant.subject, clientId: CODEX_CLIENT, scopes: ['tasks.read'] };
    const authorize = () => authorizeWrite(grants, store, caller, id);
    const { space, binding } = await authorize();
    const scope = watchScope(space);
    const active = due.filter(e => e.watch.scope === scope && now < e.until);
    let revision: string | undefined, doc: ReturnType<typeof decode> | undefined;
    if (active.length) {
        const access = await google.refresh(await vault.decrypt(id, binding.encryptedRefreshToken));
        if ((await google.findSyncFile(access)).id !== binding.fileId) throw new ServiceError('sync_document_binding_changed');
        const head = await google.syncFileContent(binding.fileId, access);
        revision = head.revision;
        if (active.some(e => e.lastState !== 'intact' || e.lastRevision !== revision)) {
            const bytes = await google.downloadSyncFile(binding.fileId, access);
            if (createHash('md5').update(bytes).digest('hex') !== head.checksum) throw new ServiceError('snapshot_conflict');
            doc = decode(bytes);
        }
        if (watchScope((await authorize()).space) !== scope) throw new ServiceError('connection_changed');
    }
    for (const entry of due) {
        let evaluate: (fields: string[]) => Result;
        if (entry.until <= now) evaluate = () => ({ state: 'expired' });
        else if (entry.watch.scope !== scope) evaluate = () => ({ state: 'binding_changed' });
        else if (!doc) evaluate = () => ({ state: 'intact', revision });
        else {
            try {
                const raw = await vault.decrypt('task-write:' + id + ':' + entry.key, entry.recovery);
                const op = recoverySchema.parse(JSON.parse(raw));
                if (digest([scope, op.taskId]) !== entry.watch.target ||
                    digest(watchedFields(op).sort()) !== digest([...entry.watch.fields].sort())) throw new ServiceError('invalid_write_evidence');
                const target = taskTarget(doc, op.taskId);
                const forced = doc.manifest.force === 'local_over_cloud';
                evaluate = fields => ({ state: inspect(op, target, fields), revision, forced });
            } catch {
                evaluate = () => ({ state: 'check_failed' });
            }
        }
        const state = await record(db, id, entry, now, evaluate);
        if (state) counts[state] = (counts[state] ?? 0) + 1;
    }
    return counts;
}
