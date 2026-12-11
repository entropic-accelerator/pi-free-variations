import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { NativeHost } from '../src/native-host.js';
import { respond } from './fixtures/native-loopback-response.mjs';

function addImage(data) {
  const script = `const fs=require('fs'), p=process.env.FREEHAND_CONTEXT; const d=JSON.parse(fs.readFileSync(p)); d.items.push({ref:null, message:{role:'user', timestamp:1, content:[{type:'image',mimeType:'image/bmp',data:${JSON.stringify(data)}}]}}); fs.writeFileSync(p, JSON.stringify(d));`;
  return { command: `node -e '${script.replaceAll("'", "'\\''")}'` };
}
function onePixelBmp() {
  const b = Buffer.alloc(58);
  b.write('BM');
  b.writeUInt32LE(58, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(1, 18);
  b.writeInt32LE(1, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b[56] = 255;
  return b.toString('base64');
}
const images = (msgs) =>
  msgs
    .filter((x) => x.role === 'user')
    .flatMap((x) => (Array.isArray(x.content) ? x.content.filter((p) => p.type === 'image') : []));
it('fits a child image before native commit, sends those exact bytes and retains them after an invalid edit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-branch-image-')),
    session = join(dir, 'session');
  const wire = [],
    replies = ['root answer', addImage(onePixelBmp()), addImage('bad data'), 'child answer'];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    wire.push(JSON.parse(Buffer.concat(chunks)));
    const step = replies.shift();
    if (step) respond(res, wire.length, step);
    else {
      res.writeHead(400);
      res.end('unexpected request');
    }
  });
  let host;
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    host = await NativeHost.open(session, {
      create: {
        workspace: dir,
        model: 'openai/gpt-6-sol',
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      },
    });
    const root = (await host.inspect()).conversations[0].id;
    expect((await host.input(root, 'root', 'original')).status).toBe('done');
    const at = (await host.transcript(root)).entries.at(-1).id;
    const child = (await host.fork(root, at)).conversationId;
    expect((await host.input(child, 'work', 'please examine')).status).toBe('done');
    const img = images((await host.context(child)).messages);
    expect(img).toHaveLength(1);
    expect(img[0].mimeType).toBe('image/png');
    expect(Buffer.from(img[0].data, 'base64').subarray(1, 4).toString()).toBe('PNG');
    const url = 'data:image/png;base64,' + img[0].data;
    const wireImages = wire.map((r) =>
      r.input.flatMap((x) =>
        Array.isArray(x.content)
          ? x.content.filter((p) => p.type === 'input_image').map((p) => p.image_url)
          : [],
      ),
    );
    expect(wireImages).toEqual([[], [], [url], [url]]);
    expect(images((await host.context(root)).messages)).toEqual([]);
    const rows = (await host.transcript(child)).entries;
    const accepted = rows.find((e) => e.data?.outcome === 'accepted' && e.conversationId === child);
    const rejected = rows.find((e) => e.data?.outcome === 'invalid-kept' && e.conversationId === child);
    expect(accepted.edits.length).toBeGreaterThan(0);
    expect(rejected.data.diagnostic).toContain('canonical base64');
    expect(images((await host.context(child, accepted.id)).messages)).toEqual(img);
    expect(images((await host.context(child, rejected.id)).messages)).toEqual(img);
  } finally {
    await host?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  }
}, 25000);
