// SPDX-License-Identifier: BUSL-1.1
//
// API-key resolution and auth-header construction for the Blackveil DNS proxy.
// Single source of truth for the "should we send Authorization?" decision so
// the free tier is never broken by an inadvertently-attached bearer token.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const KEY_FILE = '~/.bv-dns/api-key'; // For messages: never the full path.

/**
 * Resolve the configured API key. Returns an empty string for "no key"
 * (free tier). Unresolved MCPB placeholders (`${user_config.bv_api_key}`),
 * encrypted blobs, and whitespace-only values are all treated as absent.
 * Falls back to a local `~/.bv-dns/api-key` file if env is unset.
 *
 * A key that was given but cannot be used is reported in one log line. The
 * line names the case, never the key, any part of it, or the home folder.
 */
export function resolveApiKey(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const rawKey = (env.BV_API_KEY ?? '').trim();
	const problems: string[] = [];
	if (rawKey.startsWith('${')) {
		problems.push('The API key setting is not filled in.');
	} else if (rawKey.startsWith('__encrypted__')) {
		problems.push('The API key from Claude Desktop is still encrypted and cannot be used. Enter it again in the extension settings.');
	} else if (rawKey) {
		return rawKey;
	}
	let savedKey = '';
	try {
		savedKey = readFileSync(join(home, '.bv-dns', 'api-key'), 'utf-8').trim();
		if (!savedKey) problems.push(`The saved key file ${KEY_FILE} is empty.`);
	} catch (err) {
		// No saved key is the normal case, not a problem.
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
			problems.push(`The saved key file ${KEY_FILE} could not be read.`);
		}
	}
	if (problems.length) {
		const outcome = savedKey ? `Using the key saved in ${KEY_FILE}.` : 'Continuing without an API key.';
		console.error(`[bv-proxy] ${problems.join(' ')} ${outcome}`);
	}
	return savedKey;
}

/**
 * Build auth headers, attaching `Authorization: Bearer <key>` ONLY when a
 * non-empty key is given. `undefined` and `""` are treated identically →
 * NO auth header (free tier). Attaching an empty/placeholder bearer makes the
 * upstream reject the request ("Remove the token to use the free tier"), which
 * is exactly the bug this guards against.
 */
export function authHeaders(apiKey: string | undefined): Record<string, string> {
	return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}
