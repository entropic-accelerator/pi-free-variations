import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeEditWriter } from '../src/freehand/native-edit-writer.ts';
import { expect, it, vi } from 'vitest';
import { NativeHost } from '../src/native-host.ts';

function script(res, n, step) {
  if (step.error) {
    res.writeHead(step.status ?? 400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: step.error } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let seq = 0;
  const emit = (type, data) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const item = step.command
    ? {
        id: `fc_${n}`,
        call_id: `call_${n}`,
        type: 'function_call',
        status: 'completed',
        name: 'bash',
        arguments: JSON.stringify({ command: step.command }),
      }
    : {
        id: `msg_${n}`,
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: step.answer, annotations: [] }],
      };
  const response = { id: `resp_${n}`, model: 'gpt-6-sol', output: [], status: 'in_progress' };
  emit('response.created', { response });
  emit('response.output_item.added', {
    output_index: 0,
    item: step.command ? { ...item, arguments: '' } : { ...item, content: [] },
  });
  if (step.command)
    emit('response.function_call_arguments.done', {
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    });
  else
    emit('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: step.answer,
    });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', {
    response: {
      ...response,
      output: [item],
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    },
  });
  res.end();
}
function editCommand(from, to) {
  const program = `const fs=require('node:fs'); const p=process.env.FREEHAND_CONTEXT, d=JSON.parse(fs.readFileSync(p)), m=d.items.find(({message:m})=>m.role==='user' && (m.content===${JSON.stringify(from)} || m.content[0]?.text===${JSON.stringify(from)})).message; if(typeof m.content==='string')m.content=${JSON.stringify(to)};else m.content[0].text=${JSON.stringify(to)};fs.writeFileSync(p,JSON.stringify(d));`;
  return { command: `node -e '${program.replaceAll("'", "'\\''")}'` };
}
const userContents = (body) =>
  body.input.filter((x) => x.role === 'user').map((x) => x.content.map((p) => p.text).join(''));
const userIndex = (body, text) =>
  body.input.findIndex((x) => x.role === 'user' && x.content.some((p) => p.text === text));

it('compensates only a wire-attributed edit once per branch; retries use the saved continuation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-recover-')),
    session = join(dir, 'session');
  const sent = [],
    queue = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks));
    sent.push(body);
    const step = queue.shift();
    script(res, sent.length, typeof step === 'function' ? step(body) : (step ?? { error: 'UNSCHEDULED' }));
  });
  const on = once(srv, 'listening');
  srv.listen(0, '127.0.0.1');
  await on;
  let h;
  try {
    h = await NativeHost.open(session, {
      create: {
        workspace: dir,
        model: 'openai/gpt-6-sol',
        baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
      },
    });
    const root = (await h.inspect()).conversations[0].id;
    queue.push({ answer: 'root final' });
    const first = await h.input(root, 'root', 'original');
    expect(first.status).toBe('done');
    const rootRows = (await h.transcript(root)).entries;
    const child = (await h.fork(root, first.answer)).conversationId;
    const reject = (text) => (body) => ({ error: `input[${userIndex(body, text)}].content invalid type` });
    queue.push(editCommand('original', 'bad'), reject('bad'), { answer: 'recovered' });
    // Interrupt *after* the native inverse, budget and export are durable but *before*
    // continuation admission. Resume with a fresh host and the original request ID.
    const commit = NativeEditWriter.prototype.compensate;
    const crash = vi.spyOn(NativeEditWriter.prototype, 'compensate').mockImplementationOnce(async function (
      ...args
    ) {
      await commit.apply(this, args);
      throw new Error('test interruption after recovery commit');
    });
    try {
      await expect(h.input(child, 'work', 'unrelated later input')).rejects.toThrow('test interruption');
    } finally {
      crash.mockRestore();
    }
    expect(sent).toHaveLength(3);
    expect(
      (await h.transcript(child)).entries.filter((r) => r.kind === 'pi-freehand.native-recovery'),
    ).toHaveLength(1);
    await h.close();
    h = await NativeHost.open(session);
    const answer = await h.resume(child, 'work');
    expect(answer.status, JSON.stringify(answer)).toBe('done');
    expect(sent).toHaveLength(4);
    expect(userContents(sent[2])).toContain('bad');
    expect(userContents(sent[3])).not.toContain('bad');
    expect(userContents(sent[3])).toEqual(expect.arrayContaining(['original', 'unrelated later input']));
    expect(sent[3].input.some((x) => x.type === 'function_call_output')).toBe(true);
    const rows = (await h.transcript(child)).entries;
    expect(rows.filter((r) => r.kind === 'pi-freehand.native-recovery')).toHaveLength(1);
    const compensation = rows.find((r) => r.kind === 'pi-freehand.native-recovery');
    expect(rows.find((r) => r.id === compensation.data.rejected).edits.length).toBeGreaterThan(0);
    expect(rows.find((r) => r.id === compensation.data.errorEntry).model[0].stopReason).toBe('error');
    expect(JSON.stringify((await h.context(child, compensation.data.rejected)).messages)).toContain('bad');
    expect((await h.transcript(root)).entries).toEqual(rootRows);
    await h.close();
    h = await NativeHost.open(session);
    expect(await h.resume(child, 'work')).toEqual(answer);
    expect(await h.input(child, 'work', 'unrelated later input')).toEqual(answer);
    expect(sent).toHaveLength(4);
    queue.push(editCommand('original', 'another rejected change'), reject('another rejected change'));
    expect((await h.input(child, 'again', 'next user')).status).toBe('unanswered');
    expect(sent).toHaveLength(6);
    expect(
      (await h.transcript(child)).entries.filter((e) => e.kind === 'pi-freehand.native-recovery'),
    ).toHaveLength(1);
    // Forking even from a spent parent starts a fresh budget and no failure pointer.
    const fresh = (await h.fork(child, answer.answer)).conversationId;
    queue.push(editCommand('original', 'bad in fresh'), reject('bad in fresh'), { answer: 'independent' });
    expect((await h.input(fresh, 'work', 'fresh branch')).status).toBe('done');
    expect(sent).toHaveLength(9);
    expect(
      (await h.transcript(fresh)).entries.filter(
        (r) => r.conversationId === fresh && r.kind === 'pi-freehand.native-recovery',
      ),
    ).toHaveLength(1);
    // An unchanged item, absent location and a non-validation 4xx never authorize compensation.
    for (const [label, error] of [
      ['wrong field', reject('unedited input')],
      ['unlocated', () => ({ error: 'invalid image data' })],
      ['unrelated', () => ({ status: 401, error: 'invalid api key' })],
    ]) {
      const branch = (await h.fork(root, first.answer)).conversationId,
        n = sent.length;
      queue.push(editCommand('original', 'bad'), error);
      expect((await h.input(branch, label, 'unedited input')).status).toBe('unanswered');
      expect(sent).toHaveLength(n + 2);
      expect(
        (await h.transcript(branch)).entries.filter((r) => r.kind === 'pi-freehand.native-recovery'),
      ).toHaveLength(0);
    }
    // An accepted idle edit can also fail the very first request of a subsequent
    // admission. Its fresh user input (not part of the edit) must stay in the retry.
    const idle = (await h.fork(root, first.answer)).conversationId;
    queue.push({ answer: 'initialized' });
    await h.input(idle, 'init', 'init idle');
    const file = join(session, 'sessions', String(idle), 'context.json');
    const doc = JSON.parse(await readFile(file, 'utf8'));
    const msg = doc.items.find(
      (i) =>
        i.message.role === 'user' &&
        (i.message.content === 'original' || i.message.content[0]?.text === 'original'),
    ).message;
    if (typeof msg.content === 'string') msg.content = 'idle bad';
    else msg.content[0].text = 'idle bad';
    await writeFile(file, JSON.stringify(doc));
    queue.push(reject('idle bad'), { answer: 'idle recovered' });
    expect((await h.input(idle, 'idle-test', 'new idle input')).status).toBe('done');
    expect(userContents(sent.at(-1))).toEqual(expect.arrayContaining(['original', 'new idle input']));
    expect(
      (await h.transcript(idle)).entries.filter(
        (r) => r.conversationId === idle && r.kind === 'pi-freehand.native-recovery',
      ),
    ).toHaveLength(1);
    expect((await h.transcript(root)).entries).toEqual(rootRows);
    expect(queue).toHaveLength(0);
  } finally {
    await h?.close();
    srv.closeAllConnections();
    srv.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 60000);
