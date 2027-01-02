// node test/packaged-tools.mjs candidate.mcpb [previous.mcpb]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

async function check(archive) {
	const dir = mkdtempSync(join(tmpdir(), 'extension-test-'));
	const client = new Client({ name: 'package-test', version: '1' });
	try {
		const read = file => execFileSync('unzip', ['-p', archive, file], { maxBuffer: 8 * 1024 * 1024 });
		const entry = join(dir, 'server.mjs');
		writeFileSync(entry, read('dist/server.js'));
		await client.connect(new StdioClientTransport({
			command: process.execPath,
			args: ['--import', new URL('./offline-provider.mjs', import.meta.url).href, entry],
			env: { HOME: dir, USERPROFILE: dir },
			stderr: 'ignore',
		}));
		const { tools } = await client.listTools();
		assert.deepEqual(tools.map(({ name, description }) => ({ name, description })), JSON.parse(read('manifest.json')).tools);
		const labels = name => tools.find(tool => tool.name === name).annotations;
		assert.equal(labels('check_spf').readOnlyHint, true);
		assert.equal(labels('delete_brand_audit_watch').destructiveHint, true);
		const call = async (name, args) => client.callTool({ name, arguments: args });
		for (const [name, args] of [
			['check_spf', {}],
			['check_spf', { domain: 123 }],
			['check_spf', { domain: 'example.com', force_refresh: 'true' }],
			['check_spf', { domain: 'example.com', format: 'invalid' }],
			['batch_scan', { domains: [123] }],
			['compare_baseline', { domain: 'example.com', baseline: { max_high_findings: 'one' } }],
		]) {
			assert.equal((await call(name, args)).isError, true, name);
		}
		const valid = { domain: 'example.com', format: 'compact', force_refresh: false };
		const result = await call('check_spf', { ...valid, extra: true });
		assert.deepEqual(JSON.parse(result.content[0].text), valid);
		const nested = { domain: 'example.com', baseline: { grade: 'A', extra: true } };
		assert.deepEqual(JSON.parse((await call('compare_baseline', nested)).content[0].text), nested);
		return tools;
	} finally {
		await client.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const tools = await check(process.argv[2]);
if (process.argv[3]) assert.deepEqual(tools, await check(process.argv[3]));
console.log(`Verified ${tools.length} packaged tool definitions and SDK input validation.`);
