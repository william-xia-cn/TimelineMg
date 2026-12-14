import { z } from 'zod';

export const pilotFlowTtlSeconds = 30 * 60;
export const pilotSpaceIds = ['pilot-a', 'pilot-b', 'pilot-c'] as const;
export const pilotSpaceId = z.enum(pilotSpaceIds);
const pilotAccounts = z.array(z.strictObject({
    id: pilotSpaceId,
    email: z.email().transform(email => email.toLowerCase())
})).min(2).max(pilotSpaceIds.length);

export function parsePilotAccounts(value: unknown) {
    const accounts = pilotAccounts.parse(value);
    const ids = new Set(accounts.map(account => account.id));
    if (!ids.has('pilot-a') || !ids.has('pilot-b') || ids.size !== accounts.length ||
        new Set(accounts.map(account => account.email)).size !== accounts.length) {
        throw new Error('Expected distinct pilot accounts, including A and B');
    }
    return accounts;
}
