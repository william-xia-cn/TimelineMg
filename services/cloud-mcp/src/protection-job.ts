import { Firestore } from '@google-cloud/firestore';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { Google } from './google.js';
import { pilotWriteGrants } from './pilot-write-config.js';
import { scanSpace } from './protection-scan.js';
import { FirestoreStore, KmsVault } from './store.js';
import { ChromeSync } from './chrome-sync.js';
import { FirestoreWriteJournal } from './write-journal.js';

function required(name: string) {
    const value = process.env[name]?.trim();
    if (!value) throw Error('missing configuration');
    return value;
}

// One scheduled pass. Do not add Drive credentials to the existing lock-age job.
async function run() {
    const grants = pilotWriteGrants(process.env);
    const key = required('TIMEWHERE_MCP_KMS_KEY');
    const google = new Google({ clientId: required('TIMEWHERE_MCP_GOOGLE_CLIENT_ID'),
        clientSecret: required('TIMEWHERE_MCP_GOOGLE_CLIENT_SECRET'), redirectUri: required('TIMEWHERE_MCP_ORIGIN') + '/google/callback' });
    const db = new Firestore();
    const kms = new KeyManagementServiceClient();
    try {
        const store = new FirestoreStore(db), vault = new KmsVault(kms, key);
        const chromeSync = process.env.TIMEWHERE_SYNC_DEVICES ? new ChromeSync({
            grants, store, google, vault, journal: new FirestoreWriteJournal(db)
        }, JSON.parse(process.env.TIMEWHERE_SYNC_DEVICES), required('TIMEWHERE_MCP_ORIGIN')) : undefined;
        for (const id of grants.keys()) {
            try {
                await chromeSync?.recover(id);
            } catch {
                console.log(JSON.stringify({ event: 'write_protection_scan', pilot_space: id, severity: 'WARNING', reason: 'recovery_pending' }));
                process.exitCode = 1;
            }
            try {
                const counts = await scanSpace({ db, grants, google, store, vault }, id);
                if (counts.check_failed) process.exitCode = 1;
                const changed = Object.keys(counts).some(k => !['intact', 'superseded', 'expired'].includes(k));
                console.log(JSON.stringify({ event: 'write_protection_scan', pilot_space: id,
                    severity: counts.check_failed ? 'ERROR' : changed ? 'WARNING' : 'INFO', counts }));
            } catch {
                console.log(JSON.stringify({ event: 'write_protection_scan', pilot_space: id, severity: 'ERROR', reason: 'scan_failed' }));
                process.exitCode = 1;
            }
        }
    } finally {
        await Promise.all([db.terminate(), kms.close()]);
    }
}

run().catch(() => {
    console.log(JSON.stringify({ event: 'write_protection_scan', severity: 'ERROR', reason: 'job_failed' }));
    process.exitCode = 1;
});
