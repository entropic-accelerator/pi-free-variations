import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, UsageDoc, type Conversation } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeEditWriter } from '../src/freehand/native-edit-writer.js';
import { initializeNativeMeter, recordNativeMeter } from '../src/freehand/native-meter.js';

const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });
const models = createModels(),
  faux = fauxProvider();
models.setProvider(faux.provider);
async function prepared() {
  const dir = await mkdtemp(join(tmpdir(), 'native-meter-'));
  const open = async () =>
    Harness.open(
      await openNodeSqliteStorage(join(dir, 'state.sqlite')),
      { models, registry: createRegistry() },
      ctx,
    );
  const h = await open();
  const c = await h.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  await c.commit((tx) => tx.appendEntry(c.id, { kind: 'pi.user', model: [user('initial')] }), ctx);
  const w = new NativeEditWriter(dir, c);
  await w.initialize(ctx);
  await initializeNativeMeter(ctx, c);
  return { dir, h, c, w, open };
}
// Passive fixtures record Pi's cumulative usage and the raw assistant in the same transaction,
// as the native generation task does. No inference, implicit accounting, or model hook needed.
async function recordAssistant(
  c: Conversation,
  message: AssistantMessage,
  counts: [number, number],
  reported: boolean,
) {
  const [input, output] = counts;
  const cost = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 1,
    totalFromProvider: reported,
  };
  const usage: Usage = {
    input,
    output,
    cacheRead: 3,
    cacheWrite: 2,
    totalTokens: input + output + 5,
    cost,
  };
  return c.commit(async (tx) => {
    const ledger = await tx.doc(UsageDoc, c.id),
      bucket = ledger.models['faux/faux-1'];
    if (bucket) {
      bucket.input += input;
      bucket.output += output;
      bucket.cacheRead += 3;
      bucket.cacheWrite += 2;
      bucket.totalTokens += usage.totalTokens;
      bucket.cost.total += cost.total;
    } else ledger.models['faux/faux-1'] = usage;
    return (await tx.appendEntry(c.id, { kind: 'pi.assistant', model: [{ ...message, usage }] })).id;
  }, ctx);
}
const rows = async (c: Conversation) =>
  (await c.entries({ order: 'ascending' }, 200, undefined, ctx)).items;
const meterLines = async (c: Conversation) =>
  (await c.context(ctx)).messages
    .filter(
      (m) =>
        m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[harness] turn '),
    )
    .map((m) => m.content);

it('keeps model-visible historic lines but resets branch accounting and cost provenance', async () => {
  const { dir, h, c, w } = await prepared();
  try {
    const a = await recordAssistant(
      c,
      fauxAssistantMessage([fauxToolCall('edit', {}, { id: 'tool' })], { stopReason: 'toolUse' }),
      [18, 2],
      false,
    );
    const r = await c.commit(
      async (tx) =>
        (
          await tx.appendEntry(c.id, {
            kind: 'pi.tool-result',
            model: [
              {
                role: 'toolResult',
                toolName: 'edit',
                toolCallId: 'tool',
                content: [],
                isError: false,
                timestamp: 1,
              },
            ],
          })
        ).id,
      ctx,
    );
    const file = JSON.parse(await readFile(w.path, 'utf8'));
    file.items[0].message.content = 'edited';
    await writeFile(w.path, JSON.stringify(file));
    const receipt = await w.apply(ctx, { operationId: 'root:round', suffix: [a, r] });
    const at = await recordNativeMeter(ctx, c, w, models, a, receipt, 'round');
    expect(await recordNativeMeter(ctx, c, w, models, a, receipt, 'round')).toBe(at);
    const rootLine = (await meterLines(c))[0];
    expect(rootLine).toMatch(/turn 1 .*total in 23 \(cached 3\) out 2 \| cost unknown/);
    expect((await c.context(ctx, { at: receipt })).messages.some((m) => m.content === rootLine)).toBe(
      false,
    );
    const child = await c.fork(at, { ownership: { kind: 'ownerless' } }, ctx);
    const cw = new NativeEditWriter(dir, child);
    await cw.initialize(ctx);
    expect(await meterLines(child)).toEqual([rootLine]);
    const answer = await recordAssistant(child, fauxAssistantMessage('child answer'), [4, 7], true);
    const final = await recordNativeMeter(ctx, child, cw, models, answer, answer, 'final');
    // A zero-price model with a provider-reported total is not unknown. Parent's unknown cost
    // neither contaminates provenance nor contributes tokens/dollars to the child's totals.
    expect(await meterLines(child)).toEqual([
      rootLine,
      expect.stringMatching(/turn 1 .*total in 9 \(cached 3\) out 7 \| \$1.000000/),
    ]);
    expect((await child.context(ctx)).messages.at(-1)?.role).toBe('assistant');
    expect(
      (await child.context(ctx, { at: answer })).messages.filter((m) => m.content === rootLine),
    ).toHaveLength(1);
    expect((await rows(child)).find((e) => e.id === final)?.data).toMatchObject({
      turn: 1,
      input: 9,
      cost: 1,
      costEstimated: false,
      boundary: 'final',
    });
    const childFork = await child.fork(final, { ownership: { kind: 'ownerless' } }, ctx);
    expect(await meterLines(childFork)).toEqual(await meterLines(child));
    expect(await meterLines(c)).toEqual([rootLine]);
    const last = await recordAssistant(c, fauxAssistantMessage('root final'), [9, 1], true);
    await recordNativeMeter(ctx, c, w, models, last, last, 'final');
    expect(await meterLines(c)).toEqual([
      rootLine,
      expect.stringMatching(/turn 2 .*total in 37 \(cached 6\) out 3 \| cost unknown/),
    ]);
    expect(await meterLines(childFork)).toEqual(await meterLines(child));
  } finally {
    await h.close(ctx);
    await rm(dir, { force: true, recursive: true });
  }
});

it('recovers the file after an interrupted meter publication, without recounting the final answer', async () => {
  const { dir, h: initial, c, open } = await prepared();
  let h = initial;
  try {
    const a = await recordAssistant(c, fauxAssistantMessage('final'), [7, 4], true);
    const broken = new NativeEditWriter(dir, c, (point) => {
      if (point === 'before-rename') throw new Error('test interruption');
    });
    await expect(recordNativeMeter(ctx, c, broken, models, a, a, 'final')).rejects.toThrow(
      'test interruption',
    );
    const after = await rows(c),
      meters = after.filter((e) => e.kind === 'pi-freehand.native-meter');
    expect(meters).toHaveLength(1);
    await h.close(ctx);
    h = await open();
    const reopened = (await h.conversation(c.id, ctx))!;
    const writer = new NativeEditWriter(dir, reopened),
      replay = await recordNativeMeter(ctx, reopened, writer, models, a, a, 'final');
    expect(replay).toBe(meters[0]!.id);
    expect(await rows(reopened)).toEqual(after);
    await writer.requireExport(ctx, replay);
    expect(await meterLines(reopened)).toEqual([expect.stringMatching(/turn 1 .*total in 12 .*out 4/)]);
  } finally {
    await h.close(ctx);
    await rm(dir, { force: true, recursive: true });
  }
});
