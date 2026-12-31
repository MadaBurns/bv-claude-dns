#!/usr/bin/env node
// SPDX-License-Identifier: BUSL-1.1
//
// Pack-time guard (issue #29). Inspects the produced .mcpb (a zip) and fails
// if any dev cruft slipped in. Run AFTER `mcpb pack`. Picks the newest .mcpb
// in the repo root unless a path is passed as argv[2].

import { readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function newestMcpb() {
	const files = readdirSync(ROOT)
		.filter((f) => f.endsWith('.mcpb'))
		.map((f) => ({ f, m: statSync(join(ROOT, f)).mtimeMs }))
		.sort((a, b) => b.m - a.m);
	if (files.length === 0) {
		console.error('[check-bundle] No .mcpb found in repo root.');
		process.exit(1);
	}
	return join(ROOT, files[0].f);
}

const bundle = process.argv[2] ? join(ROOT, process.argv[2]) : newestMcpb();

// List archive entries via `unzip -Z1` (zip central directory).
let listing;
try {
	listing = execFileSync('unzip', ['-Z1', bundle], { encoding: 'utf-8' });
} catch (err) {
	console.error(`[check-bundle] Could not read ${bundle}: ${err.message}`);
	process.exit(1);
}
const entries = listing.split('\n').map((e) => e.trim()).filter(Boolean);

// Only the runtime and public distribution files belong in the archive.
// Check exact paths so new development files cannot ship by accident.
const expected = new Set([
	'manifest.json', 'package.json', 'assets/icon.png', 'dist/server.js',
	'README.md', 'LICENSE', 'CHANGELOG.md',
]);

for (const entry of entries) {
	if (entry === 'assets/' || entry === 'dist/') continue;
	if (!expected.delete(entry)) {
		console.error('[check-bundle] FAIL — unexpected or duplicate archive entry');
		process.exit(1);
	}
}
if (expected.size) {
	console.error(`[check-bundle] FAIL — missing files: ${[...expected].join(', ')}`);
	process.exit(1);
}

console.error(`[check-bundle] OK — ${bundle} (${entries.length} entries) contains no dev cruft.`);
