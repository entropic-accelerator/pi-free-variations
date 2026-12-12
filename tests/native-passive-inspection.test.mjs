import { it, expect } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { NativeHost } from '../src/native-host.js';
import { runNativeCli } from '../src/native-cli.js';

// A read of a private DB backup must not reconcile a live branch's file, consume its
// writer lease, admit input, or checkpoint SQLite's source WAL. The shm file is
// SQLite's transient reader-lock metadata, not committed application state.
it('reads the current WAL from separate CLI inspectors without generating or modifying source state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-passive-controls-'));
  const session = join(dir, 'session');
  let calls = 0, writer;
  const server = createServer((_req, res) => { calls++; res.writeHead(500); res.end(); });
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    writer = await NativeHost.open(session, { create: {
      workspace: dir, model: 'openai/gpt-6-sol', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    } });
    const id = ROOT_CONVERSATION_ID;
    const { at } = await writer.reset(id, 'WAL-only handoff');
    const file = join('sessions', String(id), 'context.json');
    // Deliberately unimportable local bytes. Inspection must not restore or archive them.
    await writeFile(join(session, file), 'unfinished local edit\n');
    const fingerprint = async () => Promise.all(['native.sqlite', 'native.sqlite-wal', 'native-host.json', file]
      .map(async path => createHash('sha256').update(await readFile(join(session, path))).digest('hex')));
    const before = await fingerprint();
    const run = (cmd, ...args) => runNativeCli([cmd, '--session', session, '--conversation', String(id), ...args]);
    expect((await run('context', '--at', String(at))).messages).toEqual((await writer.context(id, at)).messages);
    expect((await run('entries', '--limit', '1')).items).toHaveLength(1);
    expect((await run('window', '--min', '1', '--max', '2')).entries).toHaveLength(1);
    expect(await fingerprint()).toEqual(before);
    expect(calls).toBe(0);
  } finally {
    try { if (writer) await writer.close(); }
    finally { await new Promise(ok => server.close(ok)); await rm(dir, { recursive: true, force: true }); }
  }
});
