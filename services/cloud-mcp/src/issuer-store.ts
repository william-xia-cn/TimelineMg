import { createHash } from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import type { Adapter, AdapterPayload } from 'oidc-provider';

type RecordData = { body: string; deleteAt: Date; uid: string | null; grantId: string | null };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export class IssuerStore implements Adapter {
    constructor(private readonly db: Firestore, private readonly model: string) {}

    private get entries() {
        return this.db.collection('timewhereMcpIssuer');
    }

    private ref(id: string) {
        return this.entries.doc(digest(`${this.model}:${id}`));
    }

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number) {
        const data: RecordData = {
            body: JSON.stringify(payload),
            deleteAt: new Date(Date.now() + (expiresIn ?? 86400) * 1000),
            uid: payload.uid ? digest(`${this.model}:${payload.uid}`) : null,
            grantId: payload.grantId ?? null
        };
        await this.ref(id).set(data);
    }

    private read(data: FirebaseFirestore.DocumentData | undefined): AdapterPayload | undefined {
        if (!data || data.deleteAt.toMillis() <= Date.now()) return;
        return JSON.parse(data.body) as AdapterPayload;
    }

    async find(id: string) {
        return this.read((await this.ref(id).get()).data());
    }

    async findByUid(uid: string) {
        const result = await this.entries.where('uid', '==', digest(`${this.model}:${uid}`)).limit(1).get();
        return this.read(result.docs[0]?.data());
    }

    async findByUserCode() {
        return undefined;
    }

    async consume(id: string) {
        const ref = this.ref(id);
        await this.db.runTransaction(async tx => {
            const payload = this.read((await tx.get(ref)).data());
            if (!payload || payload.consumed) throw new Error('issuer_artifact_unavailable');
            tx.update(ref, { body: JSON.stringify({ ...payload, consumed: Math.floor(Date.now() / 1000) }) });
        });
    }

    async destroy(id: string) {
        await this.ref(id).delete();
    }

    async revokeByGrantId(grantId: string) {
        for (;;) {
            const rows = await this.entries.where('grantId', '==', grantId).limit(250).get();
            if (rows.empty) return;
            const batch = this.db.batch();
            for (const row of rows.docs) batch.delete(row.ref);
            await batch.commit();
        }
    }

    async take(id: string) {
        const ref = this.ref(id);
        return this.db.runTransaction(async tx => {
            const data = this.read((await tx.get(ref)).data());
            if (data) tx.delete(ref);
            return data;
        });
    }
}
