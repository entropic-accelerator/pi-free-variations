import { expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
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
  type EntryRecord,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeHost } from '../src/native-host.js';
import { nativeFilePath } from '../src/freehand/native-export-file.js';
import { respond } from './fixtures/native-loopback-response.js';

it('matches stock input and continue on a fork before its tool result without replaying the tool', async () => {
  const work = await mkdtemp(join(tmpdir(), 'compare-midround-'));
  let calls = 0;
  // Snapshot the export binding when each preview request reaches transport. Terminal metering
  // and publication may advance the branch head by the time the submission finishes.
  let exportFile: string | undefined;
  const cutoffs: EntryId[] = [];
  const inputs: unknown[][] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    inputs.push(JSON.parse(Buffer.concat(chunks).toString()).input);
    if (exportFile) cutoffs.push(JSON.parse(await readFile(exportFile, 'utf8')).baseEntry);
    calls++;
    respond(res, calls, calls === 1 ? { command: 'printf x >> tool-effects; printf fixture' } : 'complete');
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
    let at: EntryId, afterResult: EntryId, parentRecords: EntryRecord[];
    try {
      expect((await h.input(root, 'seed', 'run the fixture')).status).toBe('done');
      const es = (await h.transcript(root)).entries;
      parentRecords = es;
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
      expect(expected.at(-1)).toMatchObject({
        role: 'toolResult', isError: true, details: { reason: 'missing_result' },
      });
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
    const previewDir = join(work, 'preview');
    const preview = await NativeHost.open(previewDir);
    // Pass-through spy on the underlying local adapter registry (after the one-use guard),
    // not on the hook's proposed messages. Correlate each actual call with its native read.
    const adapter = vi.spyOn(Object.getPrototypeOf(models) as typeof models, 'streamSimple');
    try {
      for (const op of ['input', 'continue', 'real-result control'] as const) {
        const point = op === 'real-result control' ? afterResult : at;
        const before = calls;
        const child = (await preview.fork(root, point)).conversationId;
        const prefix = parentRecords.filter((e) => e.id <= point);
        expect((await preview.transcript(child, point)).entries).toEqual(prefix);
        if (point === at) expect((await preview.context(child)).messages).toEqual(expected);
        expect(calls).toBe(before); // Fork and inspect must not generate.
        exportFile = nativeFilePath(previewDir, child);
        const result = op === 'continue' ? await preview.continue(child, 'cont')
          : await preview.input(child, 'check', 'What happened?');
        expect(result.status, JSON.stringify(result)).toBe('done');
        expect(calls - before).toBe(1);
        const actual = adapter.mock.calls.at(-1)![1].messages;
        expect(actual).toEqual((await preview.context(child, cutoffs.at(-1)!)).messages);
        if (point === at) {
          // Same converted tool result as the stock request on its copy of this prefix, including
          // exactly the synthesized result instead of the unavailable real tool output.
          const stockTurn = op === 'input' ? 2 : 3;
          const results = (items: unknown[]) => items.filter((item) =>
            (item as { type?: string }).type === 'function_call_output');
          const stockOutputs = results(inputs[stockTurn]!);
          expect(stockOutputs).toHaveLength(1);
          expect(results(inputs.at(-1)!)).toEqual(stockOutputs);
          expect(actual).toContainEqual(expected.at(-1));
        }
        expect((await preview.transcript(child, point)).entries).toEqual(prefix);
        expect((await preview.transcript(child)).entries.filter((e) => e.kind === 'pi.tool-result'))
          .toEqual(prefix.filter((e) => e.kind === 'pi.tool-result'));
      }
      expect(adapter.mock.calls).toHaveLength(3);
      expect((await preview.transcript(root)).entries).toEqual(parentRecords);
      expect(await readFile(join(work, 'tool-effects'), 'utf8')).toBe('x');
    } finally {
      adapter.mockRestore();
      await preview.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(work, { recursive: true, force: true });
  }
});
