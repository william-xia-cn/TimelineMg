import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { spaceIdSchemaPattern } from './types.js';

const expectedTools = [
    'timewhere_space_status', 'timewhere_spaces_list', 'timewhere_task_get', 'timewhere_tasks_list'
];

function check(condition: unknown, label: string): asserts condition {
    if (!condition) throw new Error(label);
}

async function withClient(endpoint: URL, bearer: string, action: (client: Client) => Promise<void>) {
    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` }, redirect: 'error' }
    });
    const client = new Client({ name: 'timewhere-cloud-mcp-smoke', version: '1.0.0' });
    try {
        await client.connect(transport, { timeout: 60000 });
        await action(client);
    } finally {
        await client.close();
    }
}

function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    return client.callTool({ name, arguments: args }, undefined, { timeout: 60000 });
}

function failedWith(response: Awaited<ReturnType<typeof call>>, reason: string) {
    return response.isError === true &&
        z.object({ reason: z.literal(reason) }).safeParse(response.structuredContent).success;
}

async function checkAccount(endpoint: URL, bearer: string, own: string, other: string, revoked: boolean) {
    await withClient(endpoint, bearer, async client => {
        const { tools } = await client.listTools();
        check(JSON.stringify(tools.map(tool => tool.name).sort()) === JSON.stringify(expectedTools) &&
            tools.every(tool => tool.annotations?.readOnlyHint === true), 'unexpected_tools');
        const visible = await call(client, 'timewhere_spaces_list');
        const parsed = z.object({ spaces: z.array(z.object({ space_id: z.string() })) }).safeParse(visible.structuredContent);
        check(!visible.isError && parsed.success, 'space_listing_failed');
        const ids = parsed.data.spaces.map(space => space.space_id);
        check(ids.includes(own) && !ids.includes(other), 'space_listing_not_isolated');
        for (const name of ['timewhere_space_status', 'timewhere_tasks_list', 'timewhere_task_get']) {
            const forbidden = await call(client, name, { space_id: other,
                ...(name === 'timewhere_task_get' ? { task_id: 'smoke-test' } : {}) });
            check(failedWith(forbidden, 'access_denied'), 'cross_space_not_denied');
        }

        const status = await call(client, 'timewhere_space_status', { space_id: own });
        const list = await call(client, 'timewhere_tasks_list', { space_id: own, limit: 1 });
        if (revoked) {
            check(failedWith(status, 'reauthorization_required') &&
                failedWith(list, 'reauthorization_required'), 'revoked_account_still_readable');
            return;
        }
        check(!status.isError && z.object({ space_id: z.literal(own), data_source: z.literal('google_drive') })
            .safeParse(status.structuredContent).success, 'cloud_status_failed');
        const rows = z.object({ space_id: z.literal(own), tasks: z.array(z.object({ id: z.string() })).max(1) })
            .safeParse(list.structuredContent);
        check(!list.isError && rows.success, 'task_listing_failed');
        const first = rows.data.tasks[0];
        check(first, 'test_space_has_no_sample_task');
        const detail = await call(client, 'timewhere_task_get', { space_id: own, task_id: first.id });
        const match = z.object({ space_id: z.literal(own), task: z.object({ id: z.literal(first.id) }) })
            .safeParse(detail.structuredContent);
        check(!detail.isError && match.success, 'task_detail_failed');
    });
}

export async function checkRemote(config: {
    endpoint: URL;
    spaceA: string;
    spaceB: string;
    tokenA: string;
    tokenB: string;
    stage: 'before-revocation' | 'after-revocation';
}) {
    const { endpoint, spaceA, spaceB, tokenA, tokenB, stage } = config;
    check((endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && endpoint.hostname === '127.0.0.1')) &&
        endpoint.pathname === '/mcp' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, 'invalid_endpoint');
    check(spaceIdSchemaPattern.test(spaceA) && spaceIdSchemaPattern.test(spaceB) && spaceA !== spaceB, 'invalid_test_spaces');
    check(/^[A-Za-z0-9._~-]+$/.test(tokenA) && /^[A-Za-z0-9._~-]+$/.test(tokenB) && tokenA !== tokenB, 'invalid_test_tokens');
    const unauthenticated = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    check(unauthenticated.status === 401 && unauthenticated.headers.get('WWW-Authenticate')?.includes('resource_metadata='),
        'missing_oauth_challenge');
    await checkAccount(endpoint, tokenA, spaceA, spaceB, false);
    await checkAccount(endpoint, tokenB, spaceB, spaceA, stage === 'after-revocation');
    return { stage, oauth_challenge: true, read_tool_contract: true, cross_space_denied: true,
        account_a_read: true, account_b_read: stage === 'before-revocation',
        account_b_reauthorization_required: stage === 'after-revocation' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [url, spaceA, spaceB, stage] = process.argv.slice(2);
    if (stage !== 'before-revocation' && stage !== 'after-revocation') {
        console.error('Usage: smoke -- <endpoint> <space-a> <space-b> <before-revocation|after-revocation>');
        process.exitCode = 2;
    } else {
        try {
            console.log(JSON.stringify(await checkRemote({
                endpoint: new URL(url), spaceA, spaceB, stage,
                tokenA: process.env.TIMEWHERE_SMOKE_TOKEN_A ?? '',
                tokenB: process.env.TIMEWHERE_SMOKE_TOKEN_B ?? ''
            })));
        } catch (error) {
            const label = error instanceof Error && /^[a-z_]{1,60}$/.test(error.message)
                ? error.message : 'remote_connection_failed';
            console.error(JSON.stringify({ stage, status: 'failed', reason: label }));
            process.exitCode = 1;
        }
    }
}
