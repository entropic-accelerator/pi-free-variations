import { afterEach, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels, type Models } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createRequestGuard } from '../src/freehand/request-guard.js';
import { createManualCompaction } from '../src/freehand/native-compaction.js';

const close: Harness[] = [];
afterEach(async () => {
  await Promise.all(close.splice(0).map((h) => h.close(ctx)));
});
async function fixture(tamper?: 'session' | 'prompt' | 'signal' | 'opts' | 'budget' | 'identity') {
  const base = createModels(),
    provider = fauxProvider({ tokensPerSecond: 100_000 });
  provider.setResponses([fauxAssistantMessage('SUMMARY')]);
  base.setProvider(provider.provider);
  const guard = createRequestGuard(base);
  let h: Harness;
  const manual = createManualCompaction(guard, () => h),
    registry = createRegistry();
  registry.install(manual.extension);
  // Interpose immediately before the guard. Even in the exact native task invocation, a
  // different session, payload, signal, or option enabling arbitrary request transforms fails.
  const wrapped = new Proxy(guard.models, {
    get(t, key) {
      if (key !== 'completeSimple') return Reflect.get(t, key);
      const send: Models['completeSimple'] = (m, r, o) => {
        if (tamper === 'prompt')
          r.messages[1] = { role: 'user', content: 'not the selected prefix', timestamp: 0 };
        return t.completeSimple(
          m,
          r,
          tamper === 'session'
            ? { ...o, sessionId: 'other' }
            : tamper === 'signal'
              ? { ...o, signal: new AbortController().signal }
              : tamper === 'identity' ? { ...o, identity: {} }
              : tamper === 'budget' ? { ...o, maxTokens: 1 }
              : tamper === 'opts'
                ? { ...o, headers: { 'X-Changed': 'yes' } }
                : o,
        );
      };
      return send;
    },
  });
  h = await Harness.open(
    await openNodeSqliteStorage(':memory:'),
    { registry, models: wrapped, settings: { compaction: { enabled: false }, retry: { enabled: false } } },
    ctx,
  );
  close.push(h);
  const c = await h.root(ctx, {
    agent: {
      extensions: [manual.extension],
      model: { provider: 'faux', modelId: 'faux-1' },
      thinkingLevel: 'off',
      compaction: { enabled: false, keepRecentTokens: 1 },
    },
  });
  for (const text of ['prefix', 'kept'])
    await c.commit(
      (tx) =>
        tx.appendEntry(c.id, { kind: 'pi.user', model: [{ role: 'user', content: text, timestamp: 0 }] }),
      ctx,
    );
  return { h, c, manual, provider };
}
it('calls the stock summarizer only for an explicitly authorized nonempty prefix', async () => {
  const { h, c, manual, provider } = await fixture();
  expect(provider.state.callCount).toBe(0);
  // Neither manual reason nor session identity alone authorizes a request.
  expect((await h.waitForTask(await c.compact('same', ctx), ctx)).state.outcome.status).toBe('faulted');
  expect(provider.state.callCount).toBe(0);
  const result = await manual.run(c, 'same', ctx);
  expect(result.submissionId).toBeDefined();
  expect(provider.state.callCount).toBe(1);
  expect((await c.context(ctx)).messages).toMatchObject([
    { role: 'user', content: [{ text: expect.stringContaining('SUMMARY') }] },
    { role: 'user', content: 'kept' },
  ]);
  expect((await c.entries({ order: 'descending' }, 1, undefined, ctx)).items[0]).toMatchObject({
    kind: 'pi.compaction',
    data: { reason: 'manual' },
  });
});
it.each(['session', 'prompt', 'signal', 'opts', 'budget', 'identity'] as const)(
  'rejects %s tampering before adapter dispatch',
  async (mode) => {
    const { c, manual, provider } = await fixture(mode);
    await expect(manual.run(c, 'focus', ctx)).rejects.toThrow(/manual compaction faulted/i);
    expect(provider.state.callCount).toBe(0);
    expect((await c.context(ctx)).messages.map((m) => m.content)).toEqual(['prefix', 'kept']);
  },
);
