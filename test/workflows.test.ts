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

it('tests and type checks every pull request', () => {
	expect(workflow('test.yml')).toMatch(/^on:\n(?: .*\n)* {2}pull_request:/m);
	expect(commands('test.yml')).toEqual(['npm ci', 'npm run typecheck', 'npm test']);
});

it('tests before packing a release, and checks the finished package before publishing it', () => {
	const steps = commands('mcpb.yml');
	const pack = steps.indexOf('npm run mcpb:pack');
	for (const check of ['npm run typecheck', 'npm test']) {
		expect(steps.slice(0, pack)).toContain(check);
	}
	expect(steps[pack + 1]).toBe('npm run test:package -- *.mcpb');
});

it('lets only the release job write, and only what publishing needs', () => {
	const release = workflow('mcpb.yml');
	expect(release.slice(release.indexOf('\n  build-mcpb:\n')))
		.toMatch(/^\n {2}build-mcpb:\n(?: {4}.*\n)*? {4}permissions:\n {6}contents: write.*\n {4}\S/);
	expect(release.match(/permissions:/g)).toHaveLength(1);
	expect(release.match(/: write/g)).toHaveLength(1);
	expect(workflow('test.yml')).not.toContain(': write');
});
