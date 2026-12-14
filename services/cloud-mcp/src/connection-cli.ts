import { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';
import { FirestoreStore } from './store.js';
import { scopes, spaceIdSchemaPattern } from './types.js';

const configuration = z.strictObject({
    id: z.string().regex(spaceIdSchemaPattern),
    alias: z.string().min(1).max(100),
    timezone: z.string().min(1).max(64),
    ownerSubject: z.string().min(1).max(256),
    grants: z.array(z.strictObject({ clientId: z.string().min(1).max(256), scopes: z.array(z.enum(scopes)) })).max(50)
});

try {
    let input = '';
    for await (const chunk of process.stdin) {
        input += chunk.toString();
        if (input.length > 65536) throw new Error('Invalid provisioning input');
    }
    const config = configuration.parse(JSON.parse(input));
    new Intl.DateTimeFormat('en', { timeZone: config.timezone });
    if (new Set(config.grants.map(grant => grant.clientId)).size !== config.grants.length) {
        throw new Error('Duplicate client ID');
    }
    const db = new Firestore();
    try {
        await new FirestoreStore(db).provision(config);
        console.log('Space configuration saved');
    } finally {
        await db.terminate();
    }
} catch {
    console.error('Unable to provision the space. Check the input, owner binding and Firestore permissions.');
    process.exitCode = 1;
}
