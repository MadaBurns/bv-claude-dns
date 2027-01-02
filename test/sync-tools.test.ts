import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
let dir: string;

// The script writes next to itself, so give it a copy of what it changes.
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'sync-test-'));
	mkdirSync(join(dir, 'src'));
	for (const file of ['scripts/sync-tools.mjs', 'manifest.json', 'README.md']) {
		cpSync(join(ROOT, file), join(dir, file));
	}
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function sync(tools?: object[]) {
	return spawnSync(process.execPath, [
		'--import', join(ROOT, 'test/fake-scanner.mjs'), join(dir, 'scripts/sync-tools.mjs'),
	], { env: { HOME: dir, FAKE_TOOLS: JSON.stringify(tools) ?? '' }, encoding: 'utf-8' });
}

it('keeps the labels of each tool exactly as the scanner sends them', () => {
	const annotations = { title: 'Delete', readOnlyHint: false, destructiveHint: true };
	const inputSchema = { type: 'object', properties: {} };
	const run = sync([
		{ name: 'labelled', description: 'a', inputSchema, annotations },
		{ name: 'unlabelled', description: 'b', inputSchema },
	]);
	expect(run.status, run.stderr).toBe(0);
	const source = readFileSync(join(dir, 'src/fallback-tools.ts'), 'utf-8');
	const list = source.slice(source.indexOf('= [') + 2, source.lastIndexOf(';'));
	expect(JSON.parse(list)).toEqual([
		{ name: 'labelled', description: 'a', inputSchema, annotations },
		{ name: 'unlabelled', description: 'b', inputSchema },
	]);
});

it('fails and writes nothing when the scanner is unreachable', () => {
	expect(sync().status).toBe(1);
	expect(existsSync(join(dir, 'src/fallback-tools.ts'))).toBe(false);
});
