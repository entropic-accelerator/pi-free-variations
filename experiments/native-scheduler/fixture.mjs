/** Local deterministic scheduler integration fixture. No credentials or live provider. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { obj } from '@earendil-works/pi-schema';

export const modes = ['accepted', 'invalid', 'missing', 'failed', 'stale', 'wrong-branch'];
function reply(res, seqNo) {
  const first = seqNo < 3;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let seq = 0;
  const emit = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const id = first ? `resp_tool_${seqNo}` : 'resp_done';
  const item = first
    ? {
        type: 'function_call',
        id: `fc_${seqNo}`,
        call_id: `call_${seqNo}`,
        name: 'edit',
        arguments: '{}',
        status: 'completed',
      }
    : {
        type: 'message',
        id: 'msg_done',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done', annotations: [] }],
      };
  emit('response.created', {
    response: { id, status: 'in_progress', output: [] },
  });
  emit('response.output_item.added', {
    output_index: 0,
    item: first ? { ...item, arguments: '' } : { ...item, content: [] },
  });
  if (first)
    emit('response.function_call_arguments.done', {
      output_index: 0,
      item_id: item.id,
      arguments: '{}',
    });
  else
    emit('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: 'Done',
    });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', {
    response: {
      id,
      status: 'completed',
      output: [item],
      model: 'gpt-6-sol',
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    },
  });
  res.end();
}
export async function run({ mode = 'accepted', createNativeScheduler, createRequestGuard }) {
  assert.ok(modes.includes(mode));
  const denied = !['accepted', 'invalid'].includes(mode);
  const deniedReasons = [];
  const approved = [],
    wire = [],
    adapter = [],
    edits = [],
    faultRounds = [];
  const sessionDir = await mkdtemp(join(tmpdir(), 'native-generation-'));
  const storage = await openNodeSqliteStorage(join(sessionDir, 'session.sqlite'));
  let h, root, branch, rejectedBytes;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    wire.push(JSON.parse(Buffer.concat(chunks)));
    reply(res, wire.length);
  });
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const provider = openaiProvider();
    const model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol'), baseUrl };
    const models = createModels({
      authContext: {
        env: async (n) => (n === 'OPENAI_API_KEY' ? 'sk-loopback' : undefined),
        fileExists: async () => false,
      },
    });
    models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
    const tap = new Proxy(models, {
      get(t, k) {
        if (k === 'streamSimple')
          return (m, r, o) => {
            assert.equal(m.baseUrl, baseUrl);
            adapter.push(structuredClone(r.messages));
            return t.streamSimple(m, r, o);
          };
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const guard = createRequestGuard(tap);
    let previousSeal;
    const scheduler = createNativeScheduler({
      harness: () => h,
      sessionDir,
      guard,
      onApproved({ conversationId, cutoff, taskId }) {
        approved.push({ conversationId, cutoff, taskId });
      },
      faults: {
        receiptFault(boundary) {
          faultRounds.push(structuredClone(boundary));
          if (['missing', 'failed'].includes(mode) && edits.length === 2) return mode;
        },
        corruptStamp(stamp) {
          if (edits.length === 2 && mode === 'wrong-branch') return { ...stamp, branch: root.id };
          if (edits.length === 2 && mode === 'stale') {
            assert.ok(previousSeal);
            return previousSeal;
          }
          previousSeal = { ...stamp };
          return stamp;
        },
      },
    });
    const tool = defineTool({
      name: 'edit',
      description: 'Fixture file edit',
      parameters: obj({}),
      execute: async (_, api) => {
        assert.equal(api.conversationId, branch.id);
        const n = edits.length + 1;
        const path = join(sessionDir, 'sessions', `${api.conversationId}`, 'context.json');
        const file = JSON.parse(await readFile(path, 'utf8'));
        assert.equal(file.conversationId, branch.id);
        const item = file.items.find((x) => x.message.content === (n === 1 ? 'ORIGINAL' : 'EDIT-1'));
        assert.ok(item?.ref, 'last committed seed must be re-exported to the tool');
        item.message.content = `EDIT-${n}`;
        // On the successful second edit prune round one. Receipt discovery must not
        // depend on that round remaining in the effective model view.
        if (mode === 'accepted' && n === 2) {
          assert.equal(
            file.items.filter((i) => ['assistant', 'toolResult'].includes(i.message.role)).length,
            2,
          );
          file.items = file.items.filter((i) => !['assistant', 'toolResult'].includes(i.message.role));
        }
        if (mode === 'invalid' && n === 2) item.ref = 'nonexistent-slot';
        const bytes = JSON.stringify(file);
        if (mode === 'invalid' && n === 2) rejectedBytes = bytes;
        await writeFile(path, bytes);
        edits.push(api.callId);
        return {};
      },
    });
    const tools = defineExtension({ name: 'fixture.file', tools: [tool] });
    const registry = createRegistry();
    registry.install(tools);
    registry.install(scheduler);
    h = await Harness.open(
      storage,
      {
        models: guard.models,
        onReport: (report) => {
          if (report.kind === 'extension_error') deniedReasons.push(String(report.error));
        },
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false } },
      },
      ctx,
    );
    root = await h.root(ctx, {
      agent: {
        model: { provider: 'openai', modelId: model.id },
        extensions: [tools, scheduler],
        compaction: { enabled: false },
      },
    });
    const seed = await root.commit(
      (tx) =>
        tx.appendEntry(root.id, {
          kind: 'pi.user',
          model: [{ role: 'user', timestamp: 1, content: 'ORIGINAL' }],
        }),
      ctx,
    );
    branch = await root.fork(seed.id, { ownership: { kind: 'ownerless' } }, ctx);
    const originalParent = (await root.context(ctx)).messages;
    const result = await (await branch.submit({ type: 'input', content: 'Run two edits' }, ctx)).wait(ctx);
    await branch.waitForIdle(ctx);
    assert.equal(result.status, denied ? 'unanswered' : 'done', JSON.stringify(result));
    if (denied) {
      assert.match(result.detail, /no one-use context approval/);
      assert.ok(
        deniedReasons.some((e) =>
          e.includes(
            mode === 'missing' ? 'missing required boundary' : 'missing or mismatched completed boundary',
          ),
        ),
        JSON.stringify(deniedReasons),
      );
    }
    assert.equal(edits.length, 2, 'both side effects ran');
    assert.equal(new Set(edits).size, 2);
    const count = denied ? 2 : 3;
    assert.equal(wire.length, count, `post-boundary HTTP count: ${mode}`);
    assert.equal(adapter.length, count);
    assert.equal(approved.length, count);
    if (denied)
      assert.ok(
        faultRounds.some((b) => b.assistant !== undefined && b.conversationId === branch.id),
        'fault injection ran on the selected conversation',
      );
    assert.deepEqual((await root.context(ctx)).messages, originalParent);
    if (mode === 'invalid') {
      const rows = (await branch.entries({ order: 'ascending' }, 128, undefined, ctx)).items;
      const receipts = rows.filter((e) => e.kind === 'pi-freehand.native-edit');
      assert.deepEqual(
        receipts.map((e) => e.data.outcome),
        ['accepted', 'invalid-kept'],
      );
      const kept = receipts[1];
      assert.equal(kept.edits, undefined);
      assert.match(kept.data.diagnostic, /reference/);
      assert.equal(
        await readFile(
          join(sessionDir, 'sessions', `${branch.id}`, 'rejected', kept.data.importHash),
          'utf8',
        ),
        rejectedBytes,
      );
    }
    for (let i = 0; i < count; i++) {
      const { conversationId, cutoff } = approved[i];
      assert.equal(conversationId, branch.id);
      const at = (await branch.context(ctx, { at: cutoff })).messages;
      assert.deepEqual(adapter[i], at, `adapter message mismatch at ${cutoff}`);
      const seedAt = i === 0 ? 'ORIGINAL' : i === 1 || mode === 'invalid' ? 'EDIT-1' : 'EDIT-2';
      const userTexts = wire[i].input.filter((x) => x.role === 'user').map((x) => x.content[0].text);
      assert.deepEqual(userTexts, [seedAt, 'Run two edits']);
      const callIds =
        mode === 'accepted' && i === 2 ? ['call_2'] : Array.from({ length: i }, (_, n) => `call_${n + 1}`);
      for (const category of ['function_call', 'function_call_output'])
        assert.deepEqual(
          wire[i].input.filter((x) => x.type === category).map((x) => x.call_id),
          callIds,
        );
      assert.equal(wire[i].previous_response_id, undefined);
    }
    return {
      mode,
      status: result.status,
      branch: branch.id,
      cutoffs: approved.map((a) => a.cutoff),
      http: wire.length,
      adapter: adapter.length,
      afterSecondTool: wire.length - 2,
    };
  } finally {
    try {
      await h?.close(ctx);
    } finally {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
      await rm(sessionDir, { force: true, recursive: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { createNativeScheduler } = await import('../../dist/freehand/native-scheduler.js');
  const { createRequestGuard } = await import('../../dist/freehand/request-guard.js');
  for (const mode of modes)
    console.log(JSON.stringify(await run({ mode, createNativeScheduler, createRequestGuard })));
}
