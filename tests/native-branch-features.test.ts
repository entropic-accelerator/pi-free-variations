import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NativeHost } from '../src/native-host.js';
import { respond } from './fixtures/native-loopback-response.js';

/** Real host, real Bash, SQLite, and a scripted local Responses server. Each branch's
 * image edit is intentionally rejected *by the provider*, not by the local file validator. */
it('rolls back the edited image on its own fork, retaining the editing round and usage, and resumes once', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'branch-features-'));
  const session = join(workspace, 'session');
  const bmp = Buffer.alloc(58);
  bmp.write('BM');
  bmp.writeUInt32LE(58, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1, 18);
  bmp.writeInt32LE(1, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp[56] = 255;
  const edit = `const fs=require('node:fs');const p=process.env.FREEHAND_CONTEXT;const f=JSON.parse(fs.readFileSync(p));f.items.push({ref:null,message:{role:'user',content:[{type:'image',mimeType:'image/bmp',data:'${bmp.toString('base64')}'}],timestamp:1}});fs.writeFileSync(p,JSON.stringify(f));`;
  type Body = {
    input: { type?: string; role?: string; content?: { type: string; image_url?: string }[] }[];
    previous_response_id?: string;
  };
  const requests: Body[] = [];
  const url = (b: Body) =>
    b.input
      .flatMap((x) => (Array.isArray(x.content) ? x.content : []))
      .filter((x) => x.type === 'input_image')
      .map((x) => x.image_url);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    switch (requests.length) {
      case 3:
      case 6:
        return respond(res, requests.length, 'Recovered');
      case 1:
      case 4:
      case 7:
        return respond(res, requests.length, { command: `node -e '${edit.replaceAll("'", "'\\''")}'` });
      case 2:
      case 5:
      case 8: {
        const i = requests
          .at(-1)!
          .input.findIndex(
            (x) => Array.isArray(x.content) && x.content.some((y) => y.type === 'input_image'),
          );
        const j = requests.at(-1)!.input[i]?.content?.findIndex((y) => y.type === 'input_image') ?? -1;
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              type: 'invalid_request_error',
              code: 'invalid_image',
              message: `input[${i}].content[${j}] invalid image data`,
            },
          }),
        );
        return;
      }
      default:
        res.writeHead(418);
        res.end('unexpected call');
    }
  });
  let host: NativeHost | undefined;
  try {
    const started = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await started;
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP');
    host = await NativeHost.open(session, {
      create: { workspace, model: 'openai/gpt-6-sol', baseUrl: `http://127.0.0.1:${addr.port}/v1` },
    });
    const root = (await host.inspect()).conversations[0]!.id;
    expect((await host.input(root, 'seed', 'root question')).status).toBe('done');
    const parent = (await host.transcript(root)).entries;
    const parentFile = await readFile(join(session, 'sessions', String(root), 'context.json'));
    const child = (await host.fork(root, parent.at(-1)!.id)).conversationId;
    const done = await host.input(child, 'image', 'child question');
    expect(done.status, JSON.stringify(done)).toBe('done');
    expect(requests).toHaveLength(6);
    expect(requests.every((b) => b.previous_response_id === undefined)).toBe(true);
    expect(url(requests[4]!)).toEqual([expect.stringMatching(/^data:image\/png;base64,/)]);
    expect(url(requests[5]!)).toEqual([]);
    expect(requests[5]!.input.some((x) => x.type === 'function_call_output')).toBe(true);
    const childText = JSON.stringify(requests[4]!.input);
    expect(childText).toContain('child question');
    expect(childText).toContain('[harness] turn 1');
    const raw = (await host.transcript(child)).entries;
    const meters = raw.filter((e) => e.kind === 'pi-freehand.native-meter');
    expect(meters.map((e) => e.conversationId)).toEqual([root, root, child, child]);
    for (const own of [meters.slice(0, 2), meters.slice(2)]) {
      expect(own.map((e) => e.data)).toMatchObject([
        { turn: 1, boundary: 'round', input: 12, output: 3 },
        { turn: 2, boundary: 'final', input: 24, output: 6 },
      ]);
    }
    const firstEdited = raw.find(
      (e) => e.conversationId === child && e.kind === 'pi-freehand.native-edit' && e.edits?.length,
    );
    expect(firstEdited).toBeDefined();
    const withImage = await host.context(child, firstEdited!.id);
    expect(
      withImage.messages
        .flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : []))
        .some((p) => p.type === 'image'),
    ).toBe(true);
    expect(
      (await host.context(child)).messages
        .flatMap((m) => (Array.isArray(m.content) ? (m.content as { type: string }[]) : []))
        .some((p) => p.type === 'image'),
    ).toBe(false);
    await host.close();
    host = await NativeHost.open(session);
    expect((await host.resume(child, 'image')).submissionId).toBe(done.submissionId);
    expect((await host.transcript(child)).entries).toEqual(raw);
    expect((await host.transcript(root)).entries).toEqual(parent);
    expect(await readFile(join(session, 'sessions', String(root), 'context.json'))).toEqual(parentFile);
    // The fork got one fresh allowance even though its parent had already used its own.
    // The allowance is durable, not renewed by closing/reopening the host.
    const exhausted = await host.input(child, 'second-image', 'another attempt');
    expect(exhausted.status).toBe('unanswered');
    expect(requests).toHaveLength(8); // No ninth request for another recovery.
    expect((await host.transcript(root)).entries).toEqual(parent);
  } finally {
    await host?.close();
    server.closeAllConnections();
    server.close();
    await rm(workspace, { recursive: true, force: true });
  }
}, 25000);
