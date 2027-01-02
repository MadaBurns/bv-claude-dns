import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { authHeaders, resolveApiKey } from '../src/auth.js';

describe('authHeaders (free-tier guard — issue #28)', () => {
  it('attaches no Authorization header when key is undefined', () => {
    expect(authHeaders(undefined)).toEqual({});
  });

  it('attaches no Authorization header when key is an empty string', () => {
    expect(authHeaders('')).toEqual({});
  });

  it('treats undefined and "" identically (both → free tier, no header)', () => {
    expect(authHeaders(undefined)).toEqual(authHeaders(''));
  });

  it('attaches a bearer header only for a non-empty key', () => {
    expect(authHeaders('bvk_abc123')).toEqual({ Authorization: 'Bearer bvk_abc123' });
  });

  it('Authorization key is never present for falsy keys', () => {
    expect('Authorization' in authHeaders(undefined)).toBe(false);
    expect('Authorization' in authHeaders('')).toBe(false);
  });
});

describe('resolveApiKey', () => {
  // Always a fresh, empty folder: never the home folder of whoever runs this.
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'auth-test-')); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function saveKeyFile(content: string) {
    mkdirSync(join(home, '.bv-dns'));
    writeFileSync(join(home, '.bv-dns', 'api-key'), content);
  }

  it.each([
    ['unset', undefined],
    ['an unresolved MCPB placeholder', '${user_config.bv_api_key}'],
    ['still encrypted', '__encrypted__:abc'],
    ['an empty string', ''],
    ['only whitespace', '   '],
  ])('returns "" when BV_API_KEY is %s and no key is saved', (_case, value) => {
    expect(resolveApiKey({ BV_API_KEY: value }, home)).toBe('');
  });

  it('returns the trimmed key for a real value', () => {
    expect(resolveApiKey({ BV_API_KEY: '  bvk_xyz  ' }, home)).toBe('bvk_xyz');
  });

  it('uses the key saved in .bv-dns/api-key when the setting is empty', () => {
    saveKeyFile(' bvk_saved\n');
    expect(resolveApiKey({}, home)).toBe('bvk_saved');
  });

  it('prefers the setting over the saved key', () => {
    saveKeyFile('bvk_saved');
    expect(resolveApiKey({ BV_API_KEY: 'bvk_xyz' }, home)).toBe('bvk_xyz');
  });
});
