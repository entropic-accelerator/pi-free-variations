import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeHost } from '../src/native-host.js';

// Interrupt a local in-flight request (not a completed shell effect). Replaying an
// interrupted model request is allowed; a new user entry/submission is not.
it('inspects, forks, then resumes an unfinished native admission after host close', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'native-live-pointer-'));
  const session = join(workspace, 'session');
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    if (++calls === 1) return; // Held open until the first harness is closed.
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let seq = 0;
    const emit = (type: string, data: object) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
    const item = {
      type: 'message',
      id: 'msg',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'done', annotations: [] }],
    };
    const response = { id: 'resp', model: 'gpt-6-sol', status: 'in_progress', output: [] };
    emit('response.created', { response });
    emit('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
    emit('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: 'msg',
      delta: 'done',
    });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', {
      response: {
        ...response,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      },
    });
    res.end();
  });
  let h: NativeHost | undefined, view: NativeHost | undefined;
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP server');
    h = await NativeHost.open(session, {
      create: { workspace, model: 'openai/gpt-6-sol', baseUrl: `http://127.0.0.1:${address.port}/v1` },
    });
    const root = (await h.inspect()).conversations[0]!.id;
    const interrupted = h.input(root, 'work', 'hello').catch(() => {});
    await expect.poll(() => calls).toBe(1);
    // A reader can inspect committed state even while the exclusive writer is running.
    view = await NativeHost.open(session, { readOnly: true });
    const users = (await view.transcript(root)).entries.filter((e) => e.kind === 'pi.user');
    expect(users).toHaveLength(1);
    const at = users[0]!.id;
    expect((await view.context(root, at)).messages).toContainEqual(
      expect.objectContaining({ role: 'user' }),
    );
    await view.close();
    view = undefined;
    await h.close();
    await interrupted;
    h = await NativeHost.open(session);
    const child = (await h.fork(root, at)).conversationId;
    // A fork does not inherit the recovery pointer or start the paused parent.
    await expect(h.resume(child, 'work')).rejects.toThrow(/request ID/);
    expect(calls).toBe(1);
    const result = await h.resume(root, 'work');
    expect(result.status).toBe('done');
    expect(calls).toBe(2);
    expect(await h.input(root, 'work', 'hello')).toEqual(result);
    expect((await h.transcript(root)).entries.filter((e) => e.kind === 'pi.user').map((e) => e.id)).toEqual(
      [at],
    );
    expect(calls).toBe(2);
  } finally {
    await view?.close();
    await h?.close();
    server.closeAllConnections();
    server.close();
    await rm(workspace, { recursive: true, force: true });
  }
}, 15000);
