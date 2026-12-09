/** Executable compatibility checks for the future FreeHand extension, NOT a shipping profile. */
import { afterEach, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import {
  createRegistry, defineDoc, defineExtension, defineTask, defineTool, GenerationTask,
  Harness, hook, hookTask, MemoryStorage, section,
  type Extension, type GenerationCheckpoint, type Report,
} from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';

const context = BACKGROUND_CONTEXT;
const opened: Harness[] = [];
afterEach(async () => { await Promise.all(opened.splice(0).map((h) => h.close(context))); });
async function setup(extensions: Extension[] = [], contextWindow = 100_000) {
  const faux = fauxProvider({ models: [{ id: 'faux-1', contextWindow }], tokensPerSecond: 100_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  for (const extension of extensions) registry.install(extension);
  const reports: Report[] = [];
  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, onReport: (report) => reports.push(report),
    settings: { retry: { enabled: false }, compaction: { enabled: false } },
  }, context);
  opened.push(harness);
  const root = await harness.root(context, {
    agent: { model: { provider: 'faux', modelId: 'faux-1' }, extensions, compaction: { enabled: false } },
  });
  return { faux, models, registry, reports, harness, root };
}

it('selects exactly one tool and one prompt section, excluding unrelated installed extensions', async () => {
  const bash = defineTool({ name: 'bash', description: 'Test-only shell placeholder.', parameters: obj({}), execute: async () => ({}) });
  const minimal = defineExtension({ name: 'minimal', tools: [bash], sections: [section('runtime', () => 'Minimal runtime.', { tag: false })] });
  const s = await setup([minimal]);
  s.registry.install(defineExtension({ name: 'unrelated', sections: [section('extra', () => 'Must not appear')] }));
  s.faux.setResponses([(request) => {
    const systems = request.messages.filter((m) => m.role === 'system');
    expect(systems.flatMap((m) => m.toolsAdded ?? []).map((tool) => tool.name)).toEqual(['bash']);
    expect(JSON.stringify(systems)).toContain('Minimal runtime.');
    expect(JSON.stringify(systems)).not.toContain('Must not appear');
    return fauxAssistantMessage('Done');
  }]);
  expect((await (await s.root.submit({ type: 'input', content: 'Hello' }, context)).wait(context)).status).toBe('done');
});

it('uses committed projection state without rewriting immutable history', async () => {
  const Projection = defineDoc<{ summary: string }>({
    kind: 'test.projection', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
    initial: () => ({ summary: '' }), checkpointWhen: () => true,
  });
  const extension = defineExtension({ name: 'project', hooks: [hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, ctx) => {
      const projection = await api.snapshot(Projection, api.conversationId, ctx);
      return { messages: messages.map((m) => m.role === 'user' ? { ...m, content: projection!.summary } : m) };
    },
  })] });
  const s = await setup([extension]);
  await s.root.commit(async (tx) => { (await tx.doc(Projection, s.root.id)).summary = 'Short summary'; }, context);
  s.faux.setResponses([(request) => {
    expect(JSON.stringify(request.messages)).toContain('Short summary');
    expect(JSON.stringify(request.messages)).not.toContain('Original long input');
    return fauxAssistantMessage('Done');
  }]);
  await (await s.root.submit({ type: 'input', content: 'Original long input' }, context)).wait(context);
  expect(JSON.stringify((await s.root.entries({}, 100, undefined, context)).items)).toContain('Original long input');
});

it('demonstrates that a throwing beforeRequest hook is skipped, NOT fail-closed', async () => {
  const broken = defineExtension({ name: 'broken-projection', hooks: [hook(GenerationTask, {
    beforeRequest: () => { throw new Error('Cannot load projected context'); },
  })] });
  const s = await setup([broken]);
  let sawOriginal = false;
  s.faux.setResponses([(request) => {
    sawOriginal = JSON.stringify(request.messages).includes('Original history');
    return fauxAssistantMessage('Still called');
  }]);
  const settled = await (await s.root.submit({ type: 'input', content: 'Original history' }, context)).wait(context);
  expect(settled.status).toBe('done');
  expect(sawOriginal).toBe(true);
  expect(s.reports.some((report) => report.kind === 'extension_error')).toBe(true);
});

it('exposes the prepared cutoff via the host task reader, even when new input queues in a hook', async () => {
  const s = await setup();
  // Mutable outer list, immutable message arrays.
  const seen: (readonly Message[])[] = [];
  let first = true;
  const extension = defineExtension({ name: 'boundary', hooks: [hook(GenerationTask, {
    beforeRequest: async ({ messages }, api, ctx) => {
      const task = await s.harness.getTask(api.taskId, ctx);
      expect(task?.state.status).toBe('running');
      if (task?.state.status !== 'running') throw new Error('Expected request phase');
      const checkpoint = task.state.checkpoint as GenerationCheckpoint;
      expect(checkpoint.phase).toBe('request');
      if (checkpoint.phase !== 'request') throw new Error('Expected request checkpoint');
      const atCutoff = await s.root.context(ctx, { at: checkpoint.cutoff });
      expect(atCutoff.messages).toEqual(messages);
      // Task memos are durable and first-write-wins, suitable for attempt-keyed revisions.
      const key = `context-attempt-${checkpoint.attempt}`;
      expect(await api.memo(key, { cutoff: checkpoint.cutoff }, ctx)).toEqual({ cutoff: checkpoint.cutoff });
      expect(await api.memo(key, { cutoff: 'ignored' }, ctx)).toEqual({ cutoff: checkpoint.cutoff });
      if (first) {
        first = false;
        await s.root.submit({ type: 'input', content: 'Later steer', whenBusy: 'steer' }, ctx);
        expect(JSON.stringify(messages)).not.toContain('Later steer');
      }
      seen.push(messages);
      return { messages };
    },
  })] });
  s.registry.install(extension);
  await s.root.configure({ extensions: [extension] }, context);
  s.faux.setResponses([fauxAssistantMessage('First'), fauxAssistantMessage('Second')]);
  await (await s.root.submit({ type: 'input', content: 'Initial' }, context)).wait(context);
  await s.root.waitForIdle(context);
  expect(seen).toHaveLength(2);
  expect(JSON.stringify(seen[1])).toContain('Later steer');
});

it.each(['threshold', 'overflow'])('disabled compaction does not summarize on %s', async (reason) => {
  const s = await setup([], 64);
  s.faux.setResponses([reason === 'overflow'
    ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'maximum context length exceeded' })
    : fauxAssistantMessage('Done')]);
  const settled = await (await s.root.submit({ type: 'input', content: 'large '.repeat(1000) }, context)).wait(context);
  await s.root.waitForIdle(context);
  expect(settled.status).toBe(reason === 'overflow' ? 'unanswered' : 'done');
  expect(s.faux.state.callCount).toBe(1);
  const entries = await s.root.entries({}, 100, undefined, context);
  expect(entries.items.some((entry) => entry.kind === 'pi.compaction')).toBe(false);
});

it('runs transactional afterTools tasks before another request, and drains afterRun tasks after settlement', async () => {
  const counts = defineDoc<{ rounds: number; finals: number }>({
    kind: 'test.boundaries', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
    initial: () => ({ rounds: 0, finals: 0 }), checkpointWhen: () => true,
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const Boundary = defineTask<{ kind: 'rounds' | 'finals' }, { phase: 'apply' }, null>({
    name: 'test.boundary', version: 1, initial: () => ({ phase: 'apply' }),
    phases: { apply: async (task, runtime, ctx) => {
      if (task.input.kind === 'finals') { started.resolve(); await release.promise; }
      await runtime.commit(async (tx) => {
        (await tx.doc(counts, runtime.conversationId))[task.input.kind] += 1;
        return { status: 'terminal', outcome: { status: 'completed', result: null } };
      }, ctx);
    } },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
  const noop = defineTool({ name: 'noop', description: 'Test tool.', parameters: obj({}), execute: async () => ({}) });
  const extension = defineExtension({ name: 'boundaries', tools: [noop], tasks: [Boundary], hooks: [hook(GenerationTask, {
    afterTools: () => ({ tasks: [hookTask(Boundary, { kind: 'rounds' } as const)] }),
    afterRun: () => ({ tasks: [hookTask(Boundary, { kind: 'finals' } as const)] }),
  })] });
  const s = await setup([extension]);
  s.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('noop', {})], { stopReason: 'toolUse' }),
    async () => {
      expect((await s.harness.snapshot(counts, s.root.id, context))?.rounds).toBe(1);
      return fauxAssistantMessage('Done');
    },
  ]);
  try {
    const submission = await s.root.submit({ type: 'input', content: 'Go' }, context);
    expect((await submission.wait(context)).status).toBe('done');
    await started.promise;
    expect((await s.harness.snapshot(counts, s.root.id, context))?.finals).toBe(0);
    release.resolve();
    await s.root.waitForIdle(context);
    expect(await s.harness.snapshot(counts, s.root.id, context)).toEqual({ rounds: 1, finals: 1 });
  } finally { release.resolve(); }
});
