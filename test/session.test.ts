import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';

import { FALLBACK_TOOLS } from '../src/fallback-tools.js';
import pkg from '../package.json' with { type: 'json' };

const { request, handlers, configs, serverInfo } = vi.hoisted(() => ({
	request: vi.fn(),
	configs: new Map<string, object>(),
	handlers: new Map<string, (args: object) => Promise<unknown>>(),
	serverInfo: vi.fn(),
}));

vi.mock('node:https', () => ({ request }));
// Never look into the home folder of whoever runs the tests.
vi.mock('node:os', async original => ({
	...await original<typeof import('node:os')>(), homedir: () => '/nonexistent-test-home',
}));
vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
	McpServer: class {
		constructor(info: object) { serverInfo(info); }
		registerTool(name: string, config: object, handler: (args: object) => Promise<unknown>) {
			handlers.set(name, handler);
			configs.set(name, config);
		}
		async connect() {}
	},
}));

type Reply = { networkError?: Error; raw?: string; status?: number; body?: unknown; sid?: string; delay?: number; hang?: boolean };
interface Sent {
	url: string;
	headers: Record<string, string>;
	message: { method: string; params?: Record<string, unknown> };
}
const success = { result: { content: [{ type: 'text', text: 'started' }] } };

async function fakeServer(call: (sid: string, attempt: number) => Reply,
	init: (count: number) => Reply = count => ({ sid: String(count), body: { result: {} } }),
	{ apiKey = '', list = { body: { result: { tools: [{ name: 'job' }] } } } }: { apiKey?: string; list?: Reply } = {}) {
	vi.resetModules();
	vi.stubEnv('BV_API_KEY', apiKey);
	handlers.clear();
	configs.clear();
	const stats = { opens: 0, calls: [] as string[], initHeaders: [] as string[], sent: [] as Sent[] };
	request.mockImplementation((url, { headers, signal }: { headers: Record<string, string>; signal?: AbortSignal }, respond) => {
		const req = new EventEmitter();
		const sid = headers['Mcp-Session-Id'];
		let reply: Reply;
		return Object.assign(req, {
			write(data: string) {
				const message = JSON.parse(data);
				stats.sent.push({ url: String(url), headers, message });
				switch (message.method) {
					case 'initialize':
						stats.initHeaders.push(sid);
						reply = init(++stats.opens);
						break;
					case 'notifications/initialized': reply = { status: 202 }; break;
					case 'tools/list': reply = list; break;
					case 'tools/call': reply = call(sid, stats.calls.push(sid)); break;
					default: throw new Error('Unexpected method');
				}
			},
			end() {
				signal?.addEventListener('abort', () => req.emit('error', signal.reason));
				if (reply.hang) return;
				setTimeout(() => {
					if (reply.networkError) return req.emit('error', reply.networkError);
					const res = Readable.from([reply.raw ?? JSON.stringify(reply.body) ?? '']);
					respond(Object.assign(res, { statusCode: reply.status ?? 200, headers: { 'mcp-session-id': reply.sid } }));
				}, reply.delay ?? 0);
			},
		});
	});
	await import('../src/server.js');
	return { stats, run: (args = {}) => [...handlers.values()][0](args) };
}

it('sends the key, address, version and tool inputs the server expects', async () => {
	const { stats, run } = await fakeServer(() => ({ body: success }), undefined, { apiKey: 'test-key' });
	const args = { domain: 'example.com', force_refresh: true };
	await run(args);
	expect(stats.sent.map(({ message }) => message.method))
		.toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
	for (const { url, headers } of stats.sent) {
		expect(url).toBe('https://dns-mcp.blackveilsecurity.com/mcp');
		expect(headers.Authorization).toBe('Bearer test-key');
		expect(headers['User-Agent']).toBe(`bv-claude-dns-proxy/${pkg.version}`);
	}
	expect(stats.sent[0].message.params).toMatchObject({ clientInfo: { version: pkg.version } });
	expect(serverInfo).toHaveBeenLastCalledWith({ name: 'Blackveil DNS', version: pkg.version });
	expect(stats.sent[3].message.params).toEqual({ name: 'job', arguments: args });
});

it('sends no Authorization header without a key', async () => {
	const { stats, run } = await fakeServer(() => ({ body: success }));
	await run();
	expect(stats.sent).toHaveLength(4);
	for (const { headers } of stats.sent) expect(headers).not.toHaveProperty('Authorization');
});

it('passes on the labels of each tool exactly as the scanner sends them', async () => {
	const annotations = { title: 'Delete', readOnlyHint: false, destructiveHint: true };
	await fakeServer(() => ({ body: success }), undefined, {
		list: { body: { result: { tools: [{ name: 'labelled', annotations }, { name: 'unlabelled' }] } } },
	});
	expect(configs.get('labelled')).toHaveProperty('annotations', annotations);
	expect(configs.get('unlabelled')).toHaveProperty('annotations', undefined);
});

it('passes on the labels of the built-in list when the scanner is unreachable', async () => {
	await fakeServer(() => ({ body: success }), undefined, { list: { networkError: new Error('offline') } });
	expect(configs.get('delete_brand_audit_watch'))
		.toMatchObject({ annotations: { readOnlyHint: false, destructiveHint: true } });
	expect(configs.get('check_spf')).toMatchObject({ annotations: { readOnlyHint: true } });
});

it.each(['initialize', 'tools/list'])('starts with the built-in list when %s hangs', async method => {
	const abort = new AbortController();
	const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
		setTimeout(() => abort.abort(), 20);
		return abort.signal;
	});
	try {
		const { stats, run } = await fakeServer(() => ({ body: success }),
			count => count === 1 && method === 'initialize' ? { hang: true }
				: { sid: String(count), body: { result: {} } },
			method === 'tools/list' ? { list: { hang: true } } : {});
		expect(timeout.mock.calls).toEqual([[8_000]]); // One limit for the whole start.
		expect(handlers.size).toBe(FALLBACK_TOOLS.length);
		// The short limit must not reach a real call, nor leave it without a session.
		expect(await run()).toEqual(success.result);
		expect(timeout).toHaveBeenCalledTimes(1);
		expect(stats.calls).toEqual([method === 'initialize' ? '2' : '1']);
	} finally {
		timeout.mockRestore();
	}
});

it('reopens a session forgotten after the first call', async () => {
	let forgotten = false;
	const { stats, run } = await fakeServer(sid => {
		if (forgotten && sid === '1') return { status: 404, body: { error: { message: 'Session not found' } } };
		forgotten = true;
		return { body: success };
	});
	expect(await run()).toEqual(success.result);
	expect(await run()).toEqual(success.result);
	expect(stats.opens).toBe(2);
	expect(stats.calls).toEqual(['1', '1', '2']);
	expect(stats.initHeaders).toEqual([undefined, undefined]);
});

it.each([0, 40])('shares renewal even when a stale rejection arrives %i ms later', async delay => {
	let started = 0;
	const { stats, run } = await fakeServer((sid, attempt) => {
		if (sid === '1') return { status: 404, delay: attempt === 2 ? delay : 0 };
		started++;
		return { body: success };
	});
	expect(await Promise.all([run(), run()])).toEqual([success.result, success.result]);
	expect(stats.opens).toBe(2);
	expect(started).toBe(2);
});

it('stops after one retry and discards the second rejected session', async () => {
	const { stats, run } = await fakeServer(sid => sid === '3' ? { body: success }
		: { body: { error: { code: -32000, message: 'Session expired' } } });
	expect(await run()).toMatchObject({ isError: true });
	expect(stats.calls).toEqual(['1', '2']);
	expect(await run()).toEqual(success.result);
	expect(stats.calls).toEqual(['1', '2', '3']);
});

it('ignores a session header on a failed initialize and starts fresh after fallback', async () => {
	const { stats, run } = await fakeServer(() => ({ body: success }), count => count === 1
		? { sid: 'bad', body: { error: { message: 'Unavailable' } } }
		: { sid: 'new', body: { result: {} } });
	expect(await run()).toEqual(success.result);
	expect(stats.initHeaders).toEqual([undefined, undefined]);
	expect(stats.calls).toEqual(['new']);
});

it.each([401, 403, 429, 500, 503])('never repeats a job after HTTP %i', async status => {
	const { stats, run } = await fakeServer(() => ({ status, body: success }));
	await expect(run()).rejects.toThrow(String(status));
	expect(stats.calls).toEqual(['1']);
});

it.each([
	{ error: { code: -32000, message: 'Job session expired' } },
	{ result: { isError: true, content: [{ type: 'text', text: 'Session expired' }] } },
])('does not retry tool failures', async body => {
	const { stats, run } = await fakeServer(() => ({ body }));
	expect(await run()).toMatchObject({ isError: true });
	expect(stats.calls).toEqual(['1']);
});

it('recognizes a session rejection in a bad request response', async () => {
	const { stats, run } = await fakeServer(sid => sid === '1'
		? { status: 400, body: { error: { message: 'Invalid session ID' } } }
		: { body: success });
	expect(await run()).toEqual(success.result);
	expect(stats.calls).toEqual(['1', '2']);
});

it.each([400, 401, 403, 429, 500])('shows the reason for HTTP %i without retrying', async status => {
	const message = 'An eligible account is required';
	const { stats, run } = await fakeServer(() => ({ status, body: { error: { message } } }));
	await expect(run()).rejects.toThrow(message);
	expect(stats.calls).toEqual(['1']);
});

it('falls back to the HTTP status for non-JSON errors', async () => {
	const { stats, run } = await fakeServer(() => ({ status: 500, raw: '<html>Unavailable</html>' }));
	await expect(run()).rejects.toThrow('Remote HTTP 500');
	expect(stats.calls).toEqual(['1']);
});

it.each([200, 401])('preserves the initialize error at HTTP %i', async status => {
	const { stats, run } = await fakeServer(() => ({ body: success }),
		() => ({ status, body: { error: { message: 'Check your API key' } } }));
	await expect(run()).rejects.toThrow('Check your API key');
	expect(stats.opens).toBe(2); // Startup and the explicit call.
	expect(stats.calls).toEqual([]);
});

it('reports a connection failure without exposing the address or repeating a job', async () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	try {
		const networkError = Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:443'), { code: 'ECONNREFUSED' });
		const { stats, run } = await fakeServer(() => ({ networkError }));
		await expect(run()).rejects.toThrow(/^Could not reach the Blackveil server\. Check your connection and try again\.$/);
		expect(stats.calls).toEqual(['1']);
		expect(log).toHaveBeenCalledWith('[bv-proxy] ECONNREFUSED');
		expect(JSON.stringify(log.mock.calls)).not.toContain('192.0.2.1');
	} finally {
		log.mockRestore();
	}
});
