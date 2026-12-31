import { Firestore } from '@google-cloud/firestore';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { jwtVerifier } from './auth.js';
import { Connections } from './connection.js';
import { Google } from './google.js';
import { createCloudMcp } from './server.js';
import { FirestoreStore, KmsVault } from './store.js';
import { Queries } from './tasks.js';
import { pilotConnection } from './pilot-connect.js';
import { pilotWriteGrants } from './pilot-write-config.js';
import { TaskWrites } from './task-writes.js';
import { FirestoreWriteJournal } from './write-journal.js';
import { ChromeSync } from './chrome-sync.js';

function required(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
}

function serviceUrl(name: string, loopbackAllowed = false) {
    const url = new URL(required(name));
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && !(loopbackAllowed && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
        throw new Error(`Invalid URL configuration: ${name}`);
    }
    return url;
}

const publicUrl = serviceUrl('TIMEWHERE_MCP_ORIGIN', true);
if (publicUrl.pathname !== '/') throw new Error('TIMEWHERE_MCP_ORIGIN must be an origin');
const origin = publicUrl.origin;
const issuer = required('TIMEWHERE_MCP_ISSUER');
serviceUrl('TIMEWHERE_MCP_ISSUER');
const jwks = serviceUrl('TIMEWHERE_MCP_JWKS_URL');
const cursorKey = Buffer.from(required('TIMEWHERE_MCP_CURSOR_KEY'), 'base64url');
if (cursorKey.length < 32) throw new Error('TIMEWHERE_MCP_CURSOR_KEY must contain at least 32 bytes');
const port = Number(process.env.PORT ?? '8787');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');

const db = new Firestore();
const store = new FirestoreStore(db);
const vault = new KmsVault(new KeyManagementServiceClient(), required('TIMEWHERE_MCP_KMS_KEY'));
const google = new Google({
    clientId: required('TIMEWHERE_MCP_GOOGLE_CLIENT_ID'),
    clientSecret: required('TIMEWHERE_MCP_GOOGLE_CLIENT_SECRET'),
    redirectUri: `${origin}/google/callback`
});
const verify = jwtVerifier({ issuer, jwksUrl: jwks.href, audience: `${origin}/mcp` });
const connections = new Connections(store, google, vault);
const writeGrants = pilotWriteGrants(process.env);
const journal = new FirestoreWriteJournal(db);
const chromeSync = process.env.TIMEWHERE_SYNC_DEVICES ? new ChromeSync({ grants: writeGrants, store, google, vault, journal },
    JSON.parse(process.env.TIMEWHERE_SYNC_DEVICES), origin) : undefined;
const writes = writeGrants.size ? new TaskWrites(writeGrants, store, google, vault, journal,
    undefined, undefined, chromeSync?.recover.bind(chromeSync)) : undefined;
const server = createCloudMcp({
    origin, issuer, verify,
    queries: new Queries(store, google, vault, cursorKey),
    connections, store, writes, chromeSync,
    pilot: process.env.TIMEWHERE_PILOT_CONNECT === '1' ? pilotConnection({ origin, issuer, db, store, connections, verify }) : undefined
});
const bind = publicUrl.protocol === 'http:' ? '127.0.0.1' : (process.env.TIMEWHERE_MCP_BIND ?? '127.0.0.1');
server.listen(port, bind, () => console.log('TimeWhere Cloud MCP listening'));
