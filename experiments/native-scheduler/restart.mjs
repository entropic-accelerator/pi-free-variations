// Run after npm run build. No provider credentials or non-loopback network traffic.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { obj } from '@earendil-works/pi-schema';
import { createRequestGuard } from '../../dist/freehand/request-guard.js';
import { createNativeScheduler } from '../../dist/freehand/native-scheduler.js';

const original = 'restart: initial user message';
const replacement = 'restart: revised user message';
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const lines = (path) =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .map((s) => JSON.parse(s))
    : [];
const record = (path, obj) => appendFileSync(path, JSON.stringify(obj) + '\n');

// The server outlives both workers. Any duplicate dispatch is visible in a single wire log.
function respond(res, tool) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let seq = 0;
  const emit = (type, fields) =>
    res.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...fields })}\n\n`,
    );
  const id = tool ? 'resp_tool' : 'resp_finish';
  const item = tool
    ? {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'edit_file',
        arguments: '{}',
        status: 'completed',
      }
    : {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'Done', annotations: [] }],
      };
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  emit('response.output_item.added', {
    output_index: 0,
    item: tool ? { ...item, arguments: '' } : { ...item, content: [] },
  });
  if (tool)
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

async function worker(mode, dir, baseUrl) {
  assert.equal(new URL(baseUrl).hostname, '127.0.0.1');
  const provider = openaiProvider();
  const model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol'), baseUrl };
  const models = createModels({
    authContext: {
      env: async (n) => (n === 'OPENAI_API_KEY' ? 'local-test-only' : undefined),
      fileExists: async () => false,
    },
  });
  models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
  const streamLog = join(dir, 'dispatch.jsonl');
  const tap = new Proxy(models, {
    get(t, k) {
      if (k === 'streamSimple')
        return (m, r, o) => {
          assert.equal(m.baseUrl, baseUrl);
          record(streamLog, { mode, pid: process.pid, messages: r.messages, sessionId: o?.sessionId });
          return t.streamSimple(m, r, o);
        };
      const v = Reflect.get(t, k);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  // A fresh guard per process. Challenge it with the actual old dispatch payload and
  // matching model/session *before* scheduling: no approval survives via SQLite/JSON.
  const guard = createRequestGuard(tap);
  if (mode === 'resume') {
    const last = lines(streamLog).at(-1);
    assert.throws(
      () => guard.models.streamSimple(model, { messages: last.messages }, { sessionId: last.sessionId }),
      /no one-use context approval/,
    );
    assert.equal(lines(streamLog).length, 1);
  }
  let h;
  const scheduler = createNativeScheduler({
    sessionDir: dir,
    harness: () => h,
    guard,
    faults: {
      writerCheckpoint: ({ conversationId, point }) => {
        // Kill after the SQLite receipt, but before the new editing file is published.
        if (mode === 'start' && point === 'after-commit' && existsSync(join(dir, 'effects.jsonl'))) {
          record(join(dir, 'kill.jsonl'), { conversationId, point });
          process.kill(process.pid, 'SIGKILL');
        }
      },
    },
    onApproved: ({ conversationId, cutoff, taskId }) =>
      record(join(dir, 'approvals.jsonl'), { mode, pid: process.pid, conversationId, cutoff, taskId }),
  });
  const edit = defineTool({
    name: 'edit_file',
    description: 'Edit the temporary context file',
    parameters: obj({}),
    replay: 'unsafe',
    execute: async (_args, api) => {
      // Log every invocation, even an erroneous replay that fails to find the old item.
      record(join(dir, 'effects.jsonl'), { pid: process.pid, conversationId: api.conversationId });
      const path = join(dir, 'sessions', String(api.conversationId), 'context.json');
      const file = json(path),
        user = file.items.find((i) => i.message.role === 'user' && i.message.content === original);
      assert.ok(user, 'original editable seed');
      user.message.content = replacement;
      writeFileSync(path, JSON.stringify(file));
      return {};
    },
  });
  const tools = defineExtension({ name: 'fixture.restart-tool', tools: [edit] });
  const registry = createRegistry();
  registry.install(scheduler);
  registry.install(tools);
  h = await Harness.open(
    await openNodeSqliteStorage(join(dir, 'session.sqlite')),
    {
      models: guard.models,
      registry,
      settings: { compaction: { enabled: false }, retry: { enabled: false } },
    },
    ctx,
  );
  try {
    const root =
      mode === 'start'
        ? await h.root(ctx, {
            agent: {
              model: { provider: 'openai', modelId: model.id },
              extensions: [scheduler, tools],
              compaction: { enabled: false },
            },
          })
        : await h.root(ctx);
    let id;
    if (mode === 'start') {
      await root.commit(
        (tx) =>
          tx.appendEntry(root.id, {
            kind: 'pi.user',
            model: [{ role: 'user', timestamp: 1, content: original }],
          }),
        ctx,
      );
      id = await root.commit(
        (tx) => root.admit(tx, { type: 'input', content: 'Run edit_file', requestId: 'restart-once' }),
        ctx,
      );
      // Save the existing ID before wait starts scheduler. Resume never resubmits.
      writeFileSync(join(dir, 'admitted.json'), JSON.stringify(id));
    } else id = json(join(dir, 'admitted.json'));
    const submission = await h.submission(id, ctx);
    assert.ok(submission);
    const result = await submission.wait(ctx);
    assert.equal(mode, 'resume', 'expected SIGKILL during post-tool edit');
    assert.equal(result.status, 'done', JSON.stringify(result));
    await root.waitForIdle(ctx);
    const rows = (await root.entries({ order: 'ascending' }, 100, undefined, ctx)).items;
    const edits = rows.filter((e) => e.kind === 'pi-freehand.native-edit' && e.edits?.length);
    assert.equal(edits.length, 1, 'one native edit after restart');
    assert.equal(
      rows.filter((r) => r.data?.operationId === edits[0].data.operationId).length,
      1,
      'one writer receipt',
    );
    assert.equal(rows.filter((r) => r.kind === 'pi.tool-result').length, 1);
    assert.ok(
      rows.some((r) => r.kind === 'pi.user' && r.model?.[0]?.content === original),
      'immutable original preserved',
    );
    const approvals = lines(join(dir, 'approvals.jsonl')),
      sent = lines(streamLog);
    assert.deepEqual(
      approvals.map((a) => a.mode),
      ['start', 'resume'],
    );
    assert.equal(result.id, id, 'reopened the original submission, not a resubmission');
    assert.notEqual(approvals[0].pid, approvals[1].pid);
    assert.notEqual(approvals[0].cutoff, approvals[1].cutoff);
    assert.equal(sent.length, 2);
    for (const [i, a] of approvals.entries()) {
      assert.equal(a.conversationId, root.id);
      assert.equal(sent[i].pid, a.pid);
      assert.deepEqual(sent[i].messages, (await root.context(ctx, { at: a.cutoff })).messages);
    }
    assert.equal(lines(join(dir, 'effects.jsonl')).length, 1);
    assert.ok(sent[1].messages.some((m) => m.content === replacement));
  } finally {
    await h.close(ctx);
  }
}

function child(mode, dir, url) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), '--worker', mode, dir, url], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '',
      timedOut = false;
    proc.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, 20_000);
    proc.on('error', reject);
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (!timedOut && (mode === 'start' ? signal === 'SIGKILL' : code === 0)) resolve();
      else reject(Error(`worker ${mode}: ${timedOut ? 'timeout' : signal || code}\n${stderr}`));
    });
  });
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'freehand-scheduler-restart-')),
    wire = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    wire.push(JSON.parse(Buffer.concat(chunks)));
    respond(res, wire.length === 1);
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/v1`;
    await child('start', dir, url);
    assert.deepEqual(
      lines(join(dir, 'kill.jsonl')).map((x) => x.point),
      ['after-commit'],
    );
    assert.equal(wire.length, 1, 'no post-tool request before restart');
    assert.equal(lines(join(dir, 'effects.jsonl')).length, 1);
    await child('resume', dir, url);
    assert.equal(wire.length, 2, 'no repeated HTTP side effect across restart');
    assert.ok(JSON.stringify(wire[0].input).includes(original));
    assert.ok(JSON.stringify(wire[1].input).includes(replacement));
    assert.ok(!JSON.stringify(wire[1].input).includes(original));
    assert.equal(wire[1].previous_response_id, undefined);
    console.log(
      'PASS restart after SQLite edit commit: one tool side effect, one committed edit, two guarded HTTP requests, fresh approval on resume',
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}
if (process.argv[2] === '--worker') await worker(...process.argv.slice(3));
else await main();
