import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { VerifyCaller } from './auth.js';
import type { ChromeSync } from './chrome-sync.js';
import { Connections } from './connection.js';
import { showConnectionPage } from './connection-page.js';
import { detailInput, listInput, Queries, spaceInput } from './tasks.js';
import { createTaskInput, deleteTaskInput, patchTaskInput, transitionInput, type TaskWrites } from './task-writes.js';
import { ServiceError, scopes, type Caller, type Store } from './types.js';

const resourceMetadataPath = '/.well-known/oauth-protected-resource/mcp';
const callbackPath = '/google/callback';

export interface ServerOptions {
    origin: string;
    issuer: string;
    verify: VerifyCaller;
    queries: Queries;
    connections: Connections;
    store: Store;
    writes?: TaskWrites;
    chromeSync?: ChromeSync;
    pilot?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(body));
}

function reason(error: unknown): string {
    return error instanceof ServiceError ? error.reason : 'service_unavailable';
}

async function readJson(req: IncomingMessage, maximum = 65536): Promise<unknown> {
    const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') throw new ServiceError('invalid_request');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maximum) throw new ServiceError('request_too_large');
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new ServiceError('invalid_request');
    }
}

export async function toolResult(run: () => Promise<Record<string, unknown>>) {
    try {
        const value = await run();
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value };
    } catch (error) {
        const value = { status: 'error', reason: reason(error) };
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(value) }], structuredContent: value };
    }
}

export function registerReadTools(server: McpServer, queries: Queries, caller: Caller, writableSpace?: string) {
    const hints = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
    server.registerTool('timewhere_spaces_list', {
        description: 'List your TimeWhere spaces. Use task_access and the available tools to determine whether tasks can be changed; permissions lists OAuth scopes only.',
        inputSchema: z.strictObject({}), annotations: hints
    }, () => toolResult(() => queries.spaces(caller, writableSpace)));
    server.registerTool('timewhere_space_status', {
        description: 'Read the sync status and task access (read or read_write) for your TimeWhere space.',
        inputSchema: spaceInput, annotations: hints
    }, input => toolResult(() => queries.status(caller, input.space_id, writableSpace)));
    server.registerTool('timewhere_tasks_list', {
        description: 'List tasks from the latest synced TimeWhere document.', inputSchema: listInput, annotations: hints
    }, input => toolResult(() => queries.list(caller, input)));
    server.registerTool('timewhere_task_get', {
        description: 'Read one synced TimeWhere task.', inputSchema: detailInput, annotations: hints
    }, input => toolResult(() => queries.get(caller, input, input.space_id === writableSpace)));
}

function registerWriteTools(server: McpServer, writes: TaskWrites, caller: Caller) {
    const hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
    server.registerTool('timewhere_plans_list', {
        description: 'List task plans in the authorized pilot space.', inputSchema: spaceInput,
        annotations: { readOnlyHint: true, openWorldHint: true }
    }, input => toolResult(() => writes.plans(caller, input.space_id)));
    server.registerTool('timewhere_task_create', {
        description: 'Create a manual task in the authorized pilot space.', inputSchema: createTaskInput,
        annotations: { ...hints, destructiveHint: false }
    }, input => toolResult(() => writes.execute(caller, { kind: 'create', input })));
    server.registerTool('timewhere_task_update', {
        description: 'Update only the supplied fields using the current snapshot_version. To move a manual task in place, supply the destination plan_id.',
        inputSchema: patchTaskInput, annotations: hints
    }, input => toolResult(() => writes.execute(caller, { kind: 'update', input })));
    server.registerTool('timewhere_task_delete', {
        description: 'Delete a confirmed manual task using its current snapshot_version.', inputSchema: deleteTaskInput, annotations: hints
    }, input => toolResult(() => writes.execute(caller, { kind: 'delete', input })));
    for (const [verb, progress] of [['start', 'in_progress'], ['complete', 'completed'], ['reopen', 'not_started']] as const) {
        server.registerTool('timewhere_task_' + verb, {
            description: 'Set task progress to ' + progress + '.', inputSchema: transitionInput, annotations: hints
        }, input => toolResult(() => writes.execute(caller, { kind: 'update', input: { ...input, patch: { progress } } })));
    }
}

async function serveMcp(req: IncomingMessage, res: ServerResponse, { queries, writes }: ServerOptions, caller: Caller) {
    if (req.method !== 'POST') {
        json(res, 405, { reason: 'method_not_allowed' }, { Allow: 'POST' });
        return;
    }
    const body = await readJson(req);
    const server = new McpServer({ name: 'timewhere-cloud-mcp', version: '0.1.0' });
    const writableSpace = await writes?.availableSpace(caller);
    registerReadTools(server, queries, caller, writableSpace);
    if (writes && writableSpace) registerWriteTools(server, writes, caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once('close', () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}

export function createCloudMcp(options: ServerOptions) {
    const secure = new URL(options.origin).protocol === 'https:';
    const cookieName = 'timewhere_google_connection';
    const cookieAttributes = `Path=${callbackPath}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
    const resource = `${options.origin}/mcp`;
    const metadata = `${options.origin}${resourceMetadataPath}`;

    async function handle(req: IncomingMessage, res: ServerResponse) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (req.url === '/sync/v1/commit' && options.chromeSync) {
            const origin = req.headers.origin;
            if (!origin || !options.chromeSync.accepts(origin)) return json(res, 403, { reason: 'invalid_origin' });
            if (req.method !== 'POST') return json(res, 405, { reason: 'method_not_allowed' });
            const input = await readJson(req, 16 * 1024 * 1024);
            return json(res, 200, await options.chromeSync.submit(origin, input));
        }
        if (req.headers.origin !== undefined && req.headers.origin !== options.origin) {
            return json(res, 403, { reason: 'invalid_origin' });
        }
        if (!req.url?.startsWith('/') || req.url.startsWith('//')) return json(res, 400, { reason: 'invalid_request' });
        const url = new URL(req.url, options.origin);
        if (req.method === 'GET' && url.pathname === resourceMetadataPath) {
            return json(res, 200, {
                resource, authorization_servers: [options.issuer], scopes_supported: scopes, bearer_methods_supported: ['header']
            });
        }
        if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { status: 'ok' });
        if (options.pilot && await options.pilot(req, res, url)) return;
        if (req.method === 'GET' && url.pathname === '/google/connect') return showConnectionPage(res);
        if (req.method === 'GET' && url.pathname === callbackPath) {
            res.setHeader('Set-Cookie', `${cookieName}=; Max-Age=0; ${cookieAttributes}`);
            const cookies = (req.headers.cookie ?? '').split(';').map(value => value.trim())
                .filter(value => value.startsWith(`${cookieName}=`));
            const state = url.searchParams.get('state') ?? '';
            const code = url.searchParams.get('code');
            if (cookies.length !== 1 || (code && code.length > 4096)) throw new ServiceError('connection_attempt_expired');
            await options.connections.finish(state, cookies[0].slice(cookieName.length + 1), code);
            return json(res, 200, { status: 'connected' });
        }
        if (!['/mcp', '/google/connect', '/google/disconnect'].includes(url.pathname)) {
            return json(res, 404, { reason: 'not_found' });
        }
        const token = /^Bearer ([A-Za-z0-9._~-]+)$/i.exec(req.headers.authorization ?? '')?.[1];
        const caller = token ? await options.verify(token) : null;
        if (!caller) {
            return json(res, 401, { reason: 'unauthorized' }, {
                'WWW-Authenticate': `Bearer resource_metadata="${metadata}", scope="tasks.read"`
            });
        }
        if (url.pathname === '/mcp') {
            if (!caller.scopes.includes('tasks.read')) {
                return json(res, 403, { reason: 'insufficient_scope' }, {
                    'WWW-Authenticate': `Bearer error="insufficient_scope", scope="tasks.read", resource_metadata="${metadata}"`
                });
            }
            return await serveMcp(req, res, options, caller);
        }
        if (req.method !== 'POST') return json(res, 405, { reason: 'method_not_allowed' }, { Allow: 'POST' });
        const input = spaceInput.safeParse(await readJson(req));
        if (!input.success) return json(res, 400, { reason: 'invalid_request' });
        if (url.pathname === '/google/disconnect') {
            await options.store.disconnect(caller, input.data.space_id);
            return json(res, 200, { status: 'disconnected' });
        }
        const start = await options.connections.start(caller, input.data.space_id);
        return json(res, 200, { authorization_url: start.authorizationUrl }, {
            'Set-Cookie': `${cookieName}=${start.browserSecret}; Max-Age=600; ${cookieAttributes}`
        });
    }

    return createServer({ maxHeaderSize: 16384, requestTimeout: 30000, headersTimeout: 10000 }, (req, res) => {
        void handle(req, res).catch(error => {
            if (res.headersSent) return res.end();
            const failure = reason(error);
            const status = failure === 'access_denied' ? 403
                : failure === 'request_too_large' ? 413
                    : failure === 'service_unavailable' ? 503 : 400;
            json(res, status, { reason: failure }, { Connection: 'close' });
        });
    });
}
