import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { configHash, resolveConfig } from '../src/config.js';
import { main } from '../src/cli.js';

describe('configuration validation', () => {
  const base = { provider: 'faux', model: 'faux-1' };
  it.each([0, -1, NaN, Infinity, 1.5])('rejects invalid turn limit %s', async (maxTurns) => {
    await expect(resolveConfig({ ...base, maxTurns })).rejects.toThrow(/positive safe integer/);
  });
  it('rejects unsupported profiles and thinking levels', async () => {
    await expect(resolveConfig({ ...base, profile: 'unknown-profile' })).rejects.toThrow(/Supported profiles/);
    await expect(resolveConfig({ ...base, thinking: 'unlimited' })).rejects.toThrow(/thinking level/);
  });
  it('requires model identity', async () => {
    await expect(resolveConfig({ ...base, model: ' ' })).rejects.toThrow(/nonempty/);
  });
});

describe('CLI validation (no provider calls)', () => {
  it.each([
    ['resume'], ['run', '--session', '/tmp/unused'],
    ['resume', '--session', '/tmp/unused', '--model', 'changed'],
    ['inspect', '--session', '/tmp/unused', '--prompt', 'new'],
    ['run', 'extra'], ['unknown'], ['run', '--unknown'],
  ])('rejects invalid arguments %j', async (...args) => {
    await expect(main(args)).rejects.toThrow();
  });
});

it('preserves hashes of all earlier profiles from commit e34f2bc', async () => {
  const expected = JSON.parse(await readFile(new URL('./fixtures/profile-hashes.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const profile of ['baseline', 'shell', 'editable'] as const) {
    expect(configHash({ profile, provider: 'faux', model: 'faux-1', cwd: '/workspace', thinking: 'off', maxTurns: null })).toBe(expected[profile]);
  }
});
