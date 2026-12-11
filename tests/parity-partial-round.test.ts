import { expect, it } from 'vitest';
import { once } from 'node:events';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import {
  Harness,
  ROOT_CONVERSATION_ID as root,
  createRegistry,
  type EntryId,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeHost } from '../src/native-host.js';
import { exportNativeContext } from '../src/freehand/native-edit-compiler.js';
import { respond } from './fixtures/native-loopback-response.js';

it('distinguishes reading a fork at a tool call from resuming it with a synthesized missing result', async () => {
  const work = await mkdtemp(join(tmpdir(), 'compare-midround-'));
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    calls++;
    respond(res, calls, calls === 1 ? { command: 'printf fixture' } : 'complete');
  });
  try {
    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('Expected TCP');
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    const seed = join(work, 'seed');
    const h = await NativeHost.open(seed, {
      create: { workspace: work, model: 'openai/gpt-6-sol', baseUrl },
    });
    let at: EntryId, afterResult: EntryId;
    try {
      expect((await h.input(root, 'seed', 'run the fixture')).status).toBe('done');
      const es = (await h.transcript(root)).entries;
      const tool = es.find(
        (e) =>
          e.kind === 'pi.assistant' &&
          e.model?.some((m) => m.role === 'assistant' && m.stopReason === 'toolUse'),
      );
      if (!tool) throw Error('Expected a real assistant tool-call entry');
      at = tool.id;
      afterResult = es.find((e) => e.id > at && e.kind === 'pi.tool-result')!.id;
    } finally {
      await h.close();
    }
    expect(calls).toBe(2);

    // Both arms start from the same quiescent DB, same entry, same input and model/HTTP script.
    // Stock intentionally has no FreeHand hooks. Compare identical selected views *before* admission.
    for (const arm of ['stock', 'preview'] as const) await cp(seed, join(work, arm), { recursive: true });
    const models = createModels({
      authContext: {
        env: async (k) => (k === 'OPENAI_API_KEY' ? 'sk-loopback' : undefined),
        fileExists: async () => false,
      },
    });
    const provider = openaiProvider(),
      model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol')!, baseUrl };
    models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
    const stock = await Harness.open(
      await openNodeSqliteStorage(join(work, 'stock', 'native.sqlite')),
      {
        models,
        registry: createRegistry(),
        settings: { retry: { enabled: false }, compaction: { enabled: false } },
      },
      ctx,
    );
    let expected;
    try {
      const origin = (await stock.conversation(root, ctx))!;
      const child = await origin.fork(at, { ownership: { kind: 'ownerless' } }, ctx);
      const selected = await child.context(ctx);
      expected = selected.messages;
      expect(() =>
        exportNativeContext(selected, {
          conversationId: child.id,
          baseEntry: at,
          baseRevision: 0,
          exportId: 'probe',
        }),
      ).toThrow(/one-to-one|no source slot/);
      expect(expected.at(-1)).toMatchObject({ role: 'toolResult', isError: true });
      const before = calls;
      const result = await (await child.submit({ type: 'input', content: 'What happened?' }, ctx)).wait(ctx);
      expect(result.status, JSON.stringify(result)).toBe('done');
      expect(calls - before).toBe(1);
      const again = await origin.fork(at, { ownership: { kind: 'ownerless' } }, ctx);
      const cont = await (await again.submit({ type: 'continue' }, ctx)).wait(ctx);
      expect(cont.status, JSON.stringify(cont)).toBe('done');
      expect(calls - before).toBe(2);
    } finally {
      await stock.close(ctx);
    }
    const preview = await NativeHost.open(join(work, 'preview'));
    try {
      const child = (await preview.fork(root, at)).conversationId;
      expect((await preview.context(child)).messages).toEqual(expected);
      const before = calls;
      const result = await preview.input(child, 'check', 'What happened?');
      expect(result).toMatchObject({ status: 'unanswered', reason: 'faulted' });
      expect(calls - before).toBe(0);
      const again = (await preview.fork(root, at)).conversationId;
      expect(await preview.continue(again, 'cont')).toMatchObject({
        status: 'unanswered',
        reason: 'faulted',
      });
      expect(calls - before).toBe(0);
      // Adjacent entry control: identical preview registry/guard, now with a real result slot.
      const sibling = (await preview.fork(root, afterResult)).conversationId;
      expect((await preview.input(sibling, 'check', 'What happened?')).status).toBe('done');
      expect(calls - before).toBe(1);
    } finally {
      await preview.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(work, { recursive: true, force: true });
  }
});
