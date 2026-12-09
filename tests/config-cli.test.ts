import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config.js';
import { main } from '../src/cli.js';

describe('configuration validation', () => {
  const base = { provider: 'faux', model: 'faux-1' };
  it.each([0, -1, NaN, Infinity, 1.5])('rejects invalid turn limit %s', async (maxTurns) => {
    await expect(resolveConfig({ ...base, maxTurns })).rejects.toThrow(/positive safe integer/);
  });
  it('rejects unsupported profiles and thinking levels', async () => {
    await expect(resolveConfig({ ...base, profile: 'freehand' })).rejects.toThrow(/not ready/);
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
