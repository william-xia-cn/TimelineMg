import { pilotSpaceIds } from './pilot-config.js';

export type PilotWriteGrant = Readonly<{ subject: string; fileId: string }>;

export function pilotWriteGrants(env: Readonly<Record<string, string | undefined>>): ReadonlyMap<string, PilotWriteGrant> {
    const grants = new Map<string, PilotWriteGrant>();
    const subjects = new Set<string>();
    const files = new Set<string>();
    for (const id of pilotSpaceIds) {
        const key = 'TIMEWHERE_PILOT_' + id.slice(-1).toUpperCase() + '_WRITE';
        const enabled = env[key]?.trim();
        if (!enabled || enabled === '0') continue;
        if (enabled !== '1') throw new Error('Invalid write switch for ' + id);
        const subject = env[key + '_SUBJECT']?.trim() ?? '';
        const fileId = env[key + '_FILE_ID']?.trim() ?? '';
        if (!/^google:[A-Za-z0-9_-]{43}$/.test(subject) || !/^[A-Za-z0-9_-]{1,200}$/.test(fileId) ||
            subjects.has(subject) || files.has(fileId)) throw new Error('Invalid or duplicate write binding for ' + id);
        subjects.add(subject);
        files.add(fileId);
        grants.set(id, { subject, fileId });
    }
    return grants;
}
