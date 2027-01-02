// SPDX-License-Identifier: BUSL-1.1
//
// MCP proxy server for Blackveil DNS.
// Uses the MCP SDK (McpServer + StdioServerTransport) so Claude Desktop
// recognises it as a proper MCP server. Tool calls are proxied to the
// remote hosted Worker via HTTPS.
//
// Tool catalog is fetched LIVE from the upstream `tools/list` at startup, so
// the proxy can never advertise a tool the backend can't serve. A baked-in
// fallback (FALLBACK_TOOLS) is used only when the upstream is unreachable.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { request as httpsRequest } from 'node:https';
import { FALLBACK_TOOLS } from './fallback-tools.js';
import { resolveApiKey, authHeaders } from './auth.js';

const PROXY_VERSION = '2.10.1';
const MCP_URL = 'https://dns-mcp.blackveilsecurity.com/mcp';
const USER_AGENT = `bv-claude-dns-proxy/${PROXY_VERSION}`;

// Resolve once at startup. Empty string ⇒ free tier (no Authorization header).
const API_KEY = resolveApiKey();

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB
const REQUEST_TIMEOUT_MS = 30_000; // 30 seconds
const STARTUP_TIMEOUT_MS = 8_000; // For the whole catalog fetch. Claude Desktop waits for it.

const SESSION_ERROR = /^(?:mcp[ -])?(?:session(?:[ -]id)? (?:is |has )?(?:expired|invalid|not found|unknown)|(?:unknown|invalid|expired) (?:mcp[ -])?session(?:[ -]id)?)(?:[.:,;]|$)/i;

interface Reply {
	sessionRejected?: boolean;
	result?: unknown;
	error?: { message?: string };
	sessionId?: string;
}

// The promise identifies a session generation, including while it is opening.
let session: Promise<string | undefined> | undefined;

/** POST a JSON-RPC request to the remote Worker. */
function remoteCall(
	method: string, params?: Record<string, unknown>, sessionId?: string, signal?: AbortSignal,
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const body = JSON.stringify({ jsonrpc: '2.0', id: params ? 1 : undefined, method, params });
		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			Accept: 'application/json',
			'User-Agent': USER_AGENT,
			...authHeaders(API_KEY),
		};
		if (sessionId) headers['Mcp-Session-Id'] = sessionId;

		const networkFailure = (err: NodeJS.ErrnoException) => {
			const code = err.code && /^[A-Z][A-Z0-9_]+$/.test(err.code) ? err.code : 'NETWORK_ERROR';
			console.error(`[bv-proxy] ${code}`);
			reject(new Error('Could not reach the Blackveil server. Check your connection and try again.'));
		};
		const req = httpsRequest(MCP_URL, { method: 'POST', headers, timeout: REQUEST_TIMEOUT_MS, signal }, (res) => {
			let data = '';
			let bytes = 0;
			res.setEncoding('utf8');
			res.on('data', (chunk: string) => {
				bytes += Buffer.byteLength(chunk);
				if (bytes > MAX_RESPONSE_BYTES) {
					res.destroy();
					reject(new Error('Response exceeded 2 MB limit'));
					return;
				}
				data += chunk;
			});
			res.on('error', networkFailure);
			res.on('end', () => {
				const status = res.statusCode ?? 0;
				if (status === 404 && sessionId && method.startsWith('tools/')) {
					resolve({ sessionRejected: true, error: { message: 'Session not found (HTTP 404)' } });
					return;
				}
				const ok = status >= 200 && status < 300;
				if (ok && !params && !data.trim()) return resolve({});
				let reply: Reply;
				try {
					reply = JSON.parse(data);
					if (!reply || typeof reply !== 'object') throw new Error();
				} catch {
					return reject(new Error(ok ? 'Invalid JSON response' : `Remote HTTP ${status}`));
				}
				const { result, error } = reply;
				const reason = typeof error?.message === 'string' ? error.message.trim() : '';
				if ((ok || status === 400) && sessionId && method.startsWith('tools/') &&
					result === undefined && SESSION_ERROR.test(reason)) {
					return resolve({ sessionRejected: true, error });
				}
				if (!ok) return reject(new Error(reason || `Remote HTTP ${status}`));
				const sid = res.headers['mcp-session-id'];
				resolve({ result, error, sessionId: typeof sid === 'string' ? sid : undefined });
			});
		});
		req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
		req.on('error', networkFailure);
		req.write(body);
		req.end();
	});
}

async function initialize(signal?: AbortSignal): Promise<string | undefined> {
	const { result, error, sessionId } = await remoteCall('initialize', {
		protocolVersion: '2025-03-26',
		capabilities: {},
		clientInfo: { name: 'bv-claude-dns-proxy', version: PROXY_VERSION },
	}, undefined, signal);
	if (error || !result || typeof result !== 'object') throw new Error(error?.message || 'Remote initialization failed');
	const notification = await remoteCall('notifications/initialized', undefined, sessionId, signal);
	if (notification.error) throw new Error(notification.error.message || 'Remote initialization notification failed');
	return sessionId;
}

// Only an explicit protocol rejection is safe to replay. A timeout or a
// tool-level error could follow a job that has already started.
async function requestTools(
	method: 'tools/list' | 'tools/call', params: Record<string, unknown>, signal?: AbortSignal,
): Promise<Reply> {
	for (let attempt = 0; ; attempt++) {
		const current = session ??= initialize(signal);
		const sid = await current.catch(err => {
			if (session === current) session = undefined;
			throw err;
		});
		const reply = await remoteCall(method, params, sid, signal);
		if (!reply.sessionRejected) return reply;
		// A late rejection must not invalidate another caller's replacement.
		if (session === current) session = undefined;
		if (attempt > 0) return reply;
	}
}

/** Proxy a tool call to the remote Worker. */
async function callRemoteTool(name: string, args: Record<string, unknown>) {
	const resp = await requestTools('tools/call', { name, arguments: args });
	if (resp.error) {
		return { content: [{ type: 'text' as const, text: resp.error.message ?? 'Remote error' }], isError: true };
	}
	if (resp.result && typeof resp.result === 'object' && 'content' in resp.result) {
		return resp.result as { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
	}
	return { content: [{ type: 'text' as const, text: JSON.stringify(resp.result) }] };
}

// ---------------------------------------------------------------------------
// JSON Schema → Zod shape converter
//
// The upstream `tools/list` returns a full JSON Schema per tool. We convert
// the top-level `properties` into a Zod raw shape so Claude Desktop sees the
// real argument hints. Anything we can't model precisely degrades to a
// permissive type — the upstream Worker is the authoritative validator, so the
// proxy's local schema only drives the UI, never security.
// ---------------------------------------------------------------------------

interface JsonSchema {
	type?: string | string[];
	description?: string;
	enum?: unknown[];
	items?: JsonSchema;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	[k: string]: unknown;
}

function jsonSchemaToZod(schema: JsonSchema): z.ZodTypeAny {
	const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];

	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		const strings = schema.enum.filter((v): v is string => typeof v === 'string');
		if (strings.length === schema.enum.length && strings.length > 0) {
			return z.enum(strings as [string, ...string[]]);
		}
	}

	if (types.includes('string')) return z.string();
	if (types.includes('number') || types.includes('integer')) return z.number();
	if (types.includes('boolean')) return z.boolean();
	if (types.includes('array')) {
		const item = schema.items ? jsonSchemaToZod(schema.items) : z.unknown();
		return z.array(item);
	}
	if (types.includes('object')) {
		if (schema.properties) {
			return objectShapeToZod(schema).loose().meta({ additionalProperties: true });
		}
		return z.record(z.string(), z.unknown());
	}
	return z.unknown();
}

function objectShapeToZod(schema: JsonSchema): z.ZodObject<Record<string, z.ZodTypeAny>> {
	const required = new Set(schema.required ?? []);
	const shape: Record<string, z.ZodTypeAny> = {};
	for (const [key, propSchema] of Object.entries(schema.properties ?? {})) {
		let zodType = jsonSchemaToZod(propSchema);
		if (propSchema.description) zodType = zodType.describe(propSchema.description);
		if (!required.has(key)) zodType = zodType.optional();
		shape[key] = zodType;
	}
	return z.object(shape);
}

// Keep the advertised input contract from the previous SDK converter.
// z.object still strips unknown top-level keys before forwarding a call.
function toolSchema(schema: JsonSchema = {}) {
	const object = objectShapeToZod(schema);
	return Object.keys(schema.properties ?? {}).length
		? object.meta({ additionalProperties: false })
		: object;
}

interface RemoteToolDef {
	name: string;
	description?: string;
	inputSchema?: JsonSchema;
	annotations?: ToolAnnotations;
}

/**
 * Fetch the live tool catalog from the upstream `tools/list`. Returns the
 * baked-in fallback set if the upstream is unreachable / malformed / slow, so the
 * proxy still starts and serves a usable (if possibly slightly stale) catalog.
 */
async function fetchToolCatalog(): Promise<{ tools: RemoteToolDef[]; live: boolean }> {
	try {
		const resp = await requestTools('tools/list', {}, AbortSignal.timeout(STARTUP_TIMEOUT_MS));
		const result = resp.result as { tools?: RemoteToolDef[] } | undefined;
		if (resp.error || !result?.tools || result.tools.length === 0) {
			throw new Error('empty or errored tools/list');
		}
		return { tools: result.tools, live: true };
	} catch {
		console.error('[bv-proxy] Could not fetch live tool catalog. Using bundled fallback.');
		return { tools: FALLBACK_TOOLS as RemoteToolDef[], live: false };
	}
}

// ---------------------------------------------------------------------------
// Main — fetch the live catalog, register tools, connect.
// ---------------------------------------------------------------------------

const server = new McpServer({
	name: 'Blackveil DNS',
	version: PROXY_VERSION,
});

const { tools, live } = await fetchToolCatalog();

for (const tool of tools) {
	server.registerTool(
		tool.name,
		{
			description: tool.description ?? '',
			inputSchema: toolSchema(tool.inputSchema),
			// Claude uses these labels to decide whether to ask first.
			annotations: tool.annotations,
		},
		async (args) => callRemoteTool(tool.name, args as Record<string, unknown>),
	);
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[bv-proxy] Ready — ${tools.length} tools (${live ? 'live' : 'fallback'})`);
