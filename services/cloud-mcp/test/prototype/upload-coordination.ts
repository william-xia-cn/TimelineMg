import { randomUUID } from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import { ServiceError } from '../../src/types.js';
import { writeLockTime } from '../../src/write-journal.js';
import { digest } from '../../src/write-protection.js';

// Local protocol experiment only. Scope is the authenticated binding digest, not
// a client-supplied space selector. The double models the server's checks.
type Ticket = { key: string; scope: string };
export class UploadCoordination {
    constructor(private readonly db: Firestore, private readonly space: string,
        private readonly boundScope: () => string, private readonly now = Date.now) {}

    private lock() {
        return this.db.collection('timewhereMcpWriteLocks').doc(this.space);
    }

    async reserve(scope: string) {
        const ref = this.lock();
        const ticket = { key: randomUUID(), scope };
        await this.db.runTransaction(async tx => {
            if (scope !== this.boundScope()) throw new ServiceError('connection_changed');
            const row = await tx.get(ref);
            const now = this.now();
            if (row.exists && !(row.get('writer') === 'chrome' && row.get('status') === 'preparing' &&
                row.get('scope') === scope && (writeLockTime(row.get('until')) ?? Infinity) <= now)) {
                throw new ServiceError('write_busy');
            }
            tx.set(ref, { ...ticket, writer: 'chrome', status: 'preparing', createdAt: new Date(now),
                until: new Date(now + 30_000) });
        });
        return ticket;
    }

    // Only a reservation that has NOT authorized any network write may expire.
    async permit(ticket: Ticket, base: string, fresh: string, expected: string) {
        const ref = this.lock();
        return this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (ticket.scope !== this.boundScope() || row.get('scope') !== ticket.scope ||
                row.get('writer') !== 'chrome' || row.get('key') !== ticket.key ||
                row.get('status') !== 'preparing' || (writeLockTime(row.get('until')) ?? 0) <= this.now()) {
                throw new ServiceError('invalid_permit');
            }
            if (base !== fresh) {
                tx.delete(ref);
                return false;
            }
            if (expected === base) throw new ServiceError('unchanged_upload');
            tx.update(ref, { status: 'pending', base, expected });
            return true;
        });
    }

    // Variant B: all candidate bytes arrive before reservation. The client
    // never receives a permit or a callback capable of sending to Drive.
    async submit(scope: string, base: string, bytes: Buffer, transport: {
        read(): unknown;
        send(bytes: Buffer): Promise<void>;
    }) {
        const copy = Buffer.from(bytes);
        const expected = digest(JSON.parse(copy.toString('utf8')));
        if (expected === base) throw new ServiceError('unchanged_upload');
        const ticket = await this.reserve(scope);
        if (!await this.permit(ticket, base, digest(transport.read()), expected)) return false;
        try {
            await transport.send(copy);
        } catch {
            // The synthetic transport has no duplicate dispatch. Never send
            // twice; only an exact, distinct post-image can close this ticket.
            await this.confirm(ticket, digest(transport.read()));
            return true;
        }
        await this.confirm(ticket, digest(transport.read()));
        return true;
    }

    // A coordinator would need its own trusted read-back; no client assertion
    // or lock age can prove that a dispatched Drive request has finished.
    async confirm(ticket: Ticket, observed: string) {
        const ref = this.lock();
        await this.db.runTransaction(async tx => {
            const row = await tx.get(ref);
            if (ticket.scope !== this.boundScope() || row.get('scope') !== ticket.scope ||
                row.get('writer') !== 'chrome' || row.get('key') !== ticket.key ||
                row.get('status') !== 'pending' || row.get('expected') !== observed) {
                throw new ServiceError('write_review_required');
            }
            tx.delete(ref);
        });
    }
}
