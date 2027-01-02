import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const workflow = (name: string) =>
	readFileSync(join(import.meta.dirname, '..', '.github/workflows', name), 'utf-8');

/** The commands a workflow runs, in order. */
const commands = (name: string) =>
	[...workflow(name).matchAll(/^\s+(?:- )?run: (.+)$/gm)].map(match => match[1]);

it('stops the release when the current tool list cannot be fetched', () => {
	const steps = commands('mcpb.yml');
	expect(steps).toContain('npm run sync:tools');
	expect(steps.indexOf('npm run sync:tools')).toBeLessThan(steps.indexOf('npm run mcpb:pack'));
});
