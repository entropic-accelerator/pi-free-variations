import { afterEach, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, GenerationTask, Harness, hook, MemoryStorage, ProviderDoc } from '@earendil-works/pi-durable';
import { createRequestGuard } from '../src/freehand/request-guard.js';
const hosts: Harness[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.close(ctx))); });
function fixture() {
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const base = createModels(); base.setProvider(faux.provider);
  const guard = createRequestGuard(base);
  const model = base.getModel('faux', 'faux-1')!;
  const identity = { provider: 'faux', modelId: 'faux-1', sessionId: 'test-session' };
  const messages: Message[] = [{ role: 'user', content: 'Approved context', timestamp: 1 }];
  return { faux, base, guard, model, identity, messages };
}
it('requires a single-use, identity-bound, unmutated approval', async () => {
  const f = fixture();
  const send = (messages: Message[], sessionId = f.identity.sessionId) => f.guard.models.streamSimple(f.model, { messages }, { sessionId });
  expect(() => send(f.messages)).toThrow(/approval/);
  const approved = f.guard.approve(f.messages, f.identity);
  expect(() => send(structuredClone(approved))).toThrow(/approval/);
  await send([...approved]).result();
  expect(() => send(approved)).toThrow(/approval/);
  const changed = f.guard.approve(f.messages, f.identity);
  (changed[0] as { content: string }).content = 'Changed';
  expect(() => send(changed)).toThrow(/changed/);
  const wrong = f.guard.approve(f.messages, f.identity);
  expect(() => send(wrong, 'another-session')).toThrow(/session/);
  expect(() => send(wrong)).toThrow(/approval/);
  expect(() => f.guard.models.completeSimple(f.model, { messages: f.messages })).toThrow(/unsupported/);
  expect(() => f.guard.models.stream(f.model, { messages: f.messages })).toThrow(/unsupported/);
  expect(f.faux.state.callCount).toBe(1);
});
it.each(['missing', 'throwing', 'mutated', 'cloned', 'approved'] as const)('enforces %s hooks in the real generation task', async (mode) => {
  const f = fixture();
  const extension = defineExtension({ name: 'guard-test', hooks: mode === 'missing' ? [] : [hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, context) => {
      if (mode === 'throwing') throw new Error('Projection unavailable');
      const session = await api.snapshot(ProviderDoc, api.conversationId, context);
      const approved = f.guard.approve(messages, { ...f.identity, sessionId: session!.sessionId });
      if (mode === 'mutated') (approved.at(-1) as { content: string }).content = 'tampered';
      return { messages: mode === 'cloned' ? structuredClone(approved) : approved };
    },
  })] });
  const registry = createRegistry(); registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models: f.guard.models, registry,
    settings: { extensions: [extension], retry: { enabled: false }, compaction: { enabled: false } } }, ctx);
  hosts.push(harness);
  const root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  f.faux.setResponses([fauxAssistantMessage('Done')]);
  const settled = await (await root.submit({ type: 'input', content: 'Original raw history' }, ctx)).wait(ctx);
  expect(f.faux.state.callCount).toBe(mode === 'approved' ? 1 : 0);
  expect(settled.status === 'done').toBe(mode === 'approved');
});
