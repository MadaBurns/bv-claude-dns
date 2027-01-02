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

it('lets only the release job write, and runs no outside packages there', () => {
	const release = workflow('mcpb.yml');
	const [top, jobs] = release.split('\njobs:\n');
	expect(top).not.toContain('permissions:');
	const [, build, publish, ...others] = jobs.split(/^ {2}(?=[\w-]+:\n)/m);
	expect(others).toEqual([]);

	expect(build).toMatch(/^build-mcpb:\n/);
	expect(build).toMatch(/^ {4}permissions:\n {6}contents: read\n {4}\S/m);

	expect(publish).toMatch(/^publish:\n/);
	expect(publish).toMatch(/^ {4}needs: build-mcpb\n {4}if: startsWith\(github\.ref, 'refs\/tags\/'\)\n/m);
	expect(publish).toMatch(/^ {4}permissions:\n {6}contents: write.*\n {4}\S/m);
	expect(publish).not.toMatch(/\brun:/);
	expect([...publish.matchAll(/uses: ([^@\s]+)@(\S+)/g)].map(([, action]) => action))
		.toEqual(['actions/download-artifact', 'softprops/action-gh-release']);
	expect(publish).toMatch(/softprops\/action-gh-release@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/);

	expect(release.match(/: write/g)).toHaveLength(1);
	expect(workflow('test.yml')).not.toContain(': write');
});

it('hands the package and its checksums from the build to the release', () => {
	const files = [...workflow('mcpb.yml').matchAll(/(?:path|files): \|\n((?: {12}\S.*\n)+)/g)]
		.map(([, list]) => list.trim().split(/\n\s+/));
	expect(files).toEqual([['*.mcpb', 'SHA256SUMS.txt'], ['*.mcpb', 'SHA256SUMS.txt']]);
	const names = workflow('mcpb.yml').match(/name: blackveil-dns-mcpb$/gm);
	expect(names).toHaveLength(2);
});
