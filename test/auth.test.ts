import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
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
  const log = vi.spyOn(console, 'error');
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'auth-test-'));
    log.mockReset();
  });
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

  const PLACEHOLDER = 'The API key setting is not filled in.';
  const ENCRYPTED = 'The API key from Claude Desktop is still encrypted and cannot be used. Enter it again in the extension settings.';
  const UNREADABLE = 'The saved key file ~/.bv-dns/api-key could not be read.';
  const EMPTY = 'The saved key file ~/.bv-dns/api-key is empty.';
  const NO_KEY = 'Continuing without an API key.';
  const SAVED_KEY = 'Using the key saved in ~/.bv-dns/api-key.';

  it.each([
    ['${user_config.bv_api_key}', PLACEHOLDER],
    ['__encrypted__:secret-part', ENCRYPTED],
  ])('says why the setting %s was not used', (value, reason) => {
    expect(resolveApiKey({ BV_API_KEY: value }, home)).toBe('');
    expect(log.mock.calls).toEqual([[`[bv-proxy] ${reason} ${NO_KEY}`]]);

    log.mockClear();
    saveKeyFile('bvk_saved');
    expect(resolveApiKey({ BV_API_KEY: value }, home)).toBe('bvk_saved');
    expect(log.mock.calls).toEqual([[`[bv-proxy] ${reason} ${SAVED_KEY}`]]);
  });

  it('says when the saved key file cannot be read, without the full path', () => {
    mkdirSync(join(home, '.bv-dns', 'api-key'), { recursive: true });
    expect(resolveApiKey({}, home)).toBe('');
    expect(log.mock.calls).toEqual([[`[bv-proxy] ${UNREADABLE} ${NO_KEY}`]]);
  });

  it('says when the saved key file is empty', () => {
    saveKeyFile(' \n');
    expect(resolveApiKey({}, home)).toBe('');
    expect(log.mock.calls).toEqual([[`[bv-proxy] ${EMPTY} ${NO_KEY}`]]);
  });

  it('names both cases in one line', () => {
    saveKeyFile('');
    expect(resolveApiKey({ BV_API_KEY: '__encrypted__:secret-part' }, home)).toBe('');
    expect(log.mock.calls).toEqual([[`[bv-proxy] ${ENCRYPTED} ${EMPTY} ${NO_KEY}`]]);
  });

  it('stays quiet when nothing is wrong', () => {
    resolveApiKey({}, home);
    resolveApiKey({ BV_API_KEY: 'bvk_xyz' }, home);
    saveKeyFile('bvk_saved');
    resolveApiKey({}, home);
    expect(log).not.toHaveBeenCalled();
  });
});
