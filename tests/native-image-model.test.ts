import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeEditWriter } from '../src/freehand/native-edit-writer.js';

it('uses the selected child model rather than the root for idle image validation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'native-image-model-'));
  const models = createModels();
  const faux = fauxProvider({
    models: [
      { id: 'img', input: ['image', 'text'] },
      { id: 'plain', input: ['text'] },
    ],
  });
  models.setProvider(faux.provider);
  const h = await Harness.open(
    await openNodeSqliteStorage(join(dir, 'test.sqlite')),
    { models, registry: createRegistry() },
    ctx,
  );
  try {
    const root = await h.root(ctx, { agent: { model: { provider: 'faux', modelId: 'img' } } });
    const entry = await root.commit(
      (tx) =>
        tx.appendEntry(root.id, {
          kind: 'pi.user',
          model: [{ role: 'user', timestamp: 1, content: 'original' }],
        }),
      ctx,
    );
    const child = await root.fork(
      entry.id,
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'plain' } } },
      ctx,
    );
    const w = new NativeEditWriter(dir, child, undefined, models);
    await w.initialize(ctx);
    const original = await child.context(ctx),
      file = JSON.parse(await readFile(w.path, 'utf8'));
    file.items[0].message.content = [
      { type: 'text', text: 'original' },
      { type: 'image', mimeType: 'image/png', data: 'bm90YXBuZw==' },
    ];
    await writeFile(w.path, JSON.stringify(file));
    await expect(w.reconcileIdle(ctx, 'new')).rejects.toThrow('selected model does not accept images');
    expect((await child.context(ctx)).messages).toEqual(original.messages);
    expect((await root.context(ctx)).messages.at(-1)).toMatchObject({ content: 'original' });
    expect(faux.state.callCount).toBe(0);
  } finally {
    await h.close(ctx);
    await rm(dir, { recursive: true, force: true });
  }
});
