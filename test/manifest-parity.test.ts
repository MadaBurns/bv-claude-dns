import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { FALLBACK_TOOLS } from '../src/fallback-tools.js';

const ROOT = join(import.meta.dirname, '..');

function getManifestTools(): string[] {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf-8'));
  return manifest.tools.map((t: { name: string }) => t.name).sort();
}

function getFallbackTools(): string[] {
  return FALLBACK_TOOLS.map((t) => t.name).sort();
}

function getManifestVersion(): string {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf-8'));
  return manifest.version;
}

function getPackageVersion(): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'));
  return pkg.version;
}

const DEAD_TOOLS = [
  'generate_fix_plan',
  'generate_spf_record',
  'generate_dmarc_record',
  'generate_dkim_config',
  'generate_mta_sts_policy',
  'generate_rollout_plan',
];

describe('manifest / fallback parity', () => {
  // The proxy serves the upstream `tools/list` verbatim at runtime; manifest.json
  // and the bundled fallback are generated from the same source by
  // scripts/sync-tools.mjs, so they must agree with each other.
  it('manifest tools match the bundled fallback catalog exactly', () => {
    const manifestTools = getManifestTools();
    const fallbackTools = getFallbackTools();

    const missingFromManifest = fallbackTools.filter((t) => !manifestTools.includes(t));
    const extraInManifest = manifestTools.filter((t) => !fallbackTools.includes(t));

    expect(missingFromManifest, 'Tools in fallback but missing from manifest').toEqual([]);
    expect(extraInManifest, 'Tools in manifest but missing from fallback').toEqual([]);
    expect(manifestTools).toEqual(fallbackTools);
  });

  it('manifest version matches package.json version', () => {
    expect(getManifestVersion()).toBe(getPackageVersion());
  });

  it('does not advertise the removed generate_* tools (consolidated into "generate")', () => {
    const manifestTools = getManifestTools();
    const fallbackTools = getFallbackTools();
    for (const dead of DEAD_TOOLS) {
      expect(manifestTools, `manifest must not list ${dead}`).not.toContain(dead);
      expect(fallbackTools, `fallback must not list ${dead}`).not.toContain(dead);
    }
    expect(manifestTools, 'replacement "generate" tool present').toContain('generate');
  });

  it('manifest description count matches the tool count', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf-8'));
    const m = manifest.description.match(/\b(\d+) tools\b/);
    expect(m, 'description states a tool count').not.toBeNull();
    expect(Number(m![1])).toBe(manifest.tools.length);
  });
});

describe('submission guide', () => {
  const guide = readFileSync(join(ROOT, 'docs/directory-submission-guide.html'), 'utf-8');
  const count = (match: (labels: NonNullable<(typeof FALLBACK_TOOLS)[number]['annotations']>) => boolean) =>
    FALLBACK_TOOLS.filter((t) => t.annotations && match(t.annotations)).length;

  it('describes the tool labels as they are', () => {
    expect(count(() => true)).toBe(FALLBACK_TOOLS.length);
    expect(FALLBACK_TOOLS.filter((t) => t.annotations?.destructiveHint).map((t) => t.name))
      .toEqual(['delete_brand_audit_watch']);
    expect(guide).toContain(`All ${FALLBACK_TOOLS.length} tools are labelled.`);
    expect(guide).toContain(`${count((l) => l.readOnlyHint === true)} are read-only`);
    expect(guide).toContain(`The other ${count((l) => l.readOnlyHint === false)} `);
  });
});

describe('project documents', () => {
  const read = (file: string) => readFileSync(join(ROOT, file), 'utf-8');

  it.each(['README.md', 'CLAUDE.md', 'docs/directory-submission-guide.html'])('%s states no outdated tool count', (file) => {
    const counts = [...read(file).matchAll(/\b(\d+) (?:[\w/]+ ){0,5}tools\b|Tool Count<\/label>\s*<div class="value">(\d+)/g)]
      .map((m) => Number(m[1] ?? m[2]));
    for (const count of counts) expect(count).toBe(FALLBACK_TOOLS.length);
  });

  it('describe what the project has and does', () => {
    expect(read('CLAUDE.md')).not.toMatch(/No test framework|event-stream/);
    expect(read('docs/directory-submission-guide.html')).not.toContain('Passive, read-only checks');
    expect(read('CHANGELOG.md')).not.toContain('field added to manifest.json');
  });

  it('keeps checksums on the release page only, where they match the files', () => {
    expect(existsSync(join(ROOT, 'SHA256SUMS.txt'))).toBe(false);
  });
});
