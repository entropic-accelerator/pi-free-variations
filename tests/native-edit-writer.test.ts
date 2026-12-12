import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, type Conversation } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeEditWriter, type WriterCheckpoint } from '../src/freehand/native-edit-writer.js';

const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });
const toolResult = {
  role: 'toolResult' as const,
  toolCallId: 'edit',
  toolName: 'write',
  content: [{ type: 'text' as const, text: 'done' }],
  isError: false,
  timestamp: 1,
};
const get = async (w: NativeEditWriter) => JSON.parse(await readFile(w.path, 'utf8'));
const rows = async (c: Conversation) => (await c.entries({ order: 'ascending' }, 100, undefined, ctx)).items;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
async function fixture(checkpoint?: (p: WriterCheckpoint) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'native-writer-'));
  const models = createModels(),
    faux = fauxProvider();
  models.setProvider(faux.provider);
  const h = await Harness.open(
    await openNodeSqliteStorage(join(dir, 'state.sqlite')),
    { models, registry: createRegistry() },
    ctx,
  );
  cleanup.push(async () => {
    await h.close(ctx);
    await rm(dir, { recursive: true, force: true });
  });
  const c = await h.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  const original = await c.commit(
    (tx) => tx.appendEntry(c.id, { kind: 'pi.user', model: [user('source')] }),
    ctx,
  );
  const w = new NativeEditWriter(dir, c, checkpoint);
  await w.initialize(ctx);
  const baseFile = await get(w);
  baseFile.items[0].message.content = 'edited';
  await writeFile(w.path, JSON.stringify(baseFile));
  return { dir, c, w, original, baseFile };
}
async function appendRound(c: Conversation) {
  const assistant = fauxAssistantMessage([fauxToolCall('write', {}, { id: 'edit' })], {
    timestamp: 1,
    stopReason: 'toolUse',
  });
  const a = await c.commit((tx) => tx.appendEntry(c.id, { kind: 'pi.assistant', model: [assistant] }), ctx);
  const b = await c.commit(
    (tx) => tx.appendEntry(c.id, { kind: 'pi.tool-result', model: [toolResult] }),
    ctx,
  );
  return { assistant, suffix: [a.id, b.id] };
}

it('commits edits once against an immutable prefix and the exact newer editing round', async () => {
  const { c, w, original, baseFile } = await fixture();
  const { assistant, suffix } = await appendRound(c);
  const op = { operationId: 'round-a', suffix };
  const id = await w.apply(ctx, op);
  expect((await c.context(ctx, { at: id })).messages.slice(-3)).toEqual([
    user('edited'),
    assistant,
    toolResult,
  ]);
  expect((await c.context(ctx, { at: original.id })).messages.at(-1)).toEqual(user('source'));
  expect(await get(w)).toMatchObject({ baseRevision: 1, baseEntry: id, conversationId: c.id });
  expect(await w.apply(ctx, op)).toBe(id);
  const second = await w.apply(ctx, { operationId: 'round-b', suffix: [] });
  expect(second).not.toBe(id);
  expect((await rows(c)).filter((e) => e.kind === 'pi-freehand.native-edit')).toHaveLength(2);
  expect(await w.apply(ctx, op)).toBe(id); // even after subsequent successful operations
  await expect(w.apply(ctx, { operationId: op.operationId, suffix: [] })).rejects.toThrow(
    /different boundary/,
  );
  await writeFile(w.path, JSON.stringify(baseFile)); // old export does not become current on replay
  await expect(w.apply(ctx, { operationId: 'stale', suffix: [] })).rejects.toThrow(/stale/);
  expect((await rows(c)).at(-1)!.id).toBe(second);
});

it('checks even omitted interior entries when the final suffix ID matches', async () => {
  const { c, w } = await fixture();
  await c.commit((tx) => tx.appendEntry(c.id, { kind: 'test.injected' }), ctx);
  const { suffix } = await appendRound(c),
    before = await rows(c);
  await expect(w.apply(ctx, { operationId: 'skipped', suffix })).rejects.toThrow(/suffix/);
  await expect(
    w.apply(ctx, { operationId: 'everything', suffix: [before.at(-3)!.id, ...suffix] }),
  ).rejects.toThrow(/tool round/);
  expect(await rows(c)).toEqual(before);
});

it('rejects history appended after compilation but before its atomic commit', async () => {
  let intervene: (() => Promise<unknown>) | undefined;
  const { c, w } = await fixture((p) => {
    if (p === 'before-commit') return intervene?.();
  });
  intervene = () =>
    c.commit((tx) => tx.appendEntry(c.id, { kind: 'pi.user', model: [user('concurrent')] }), ctx);
  await expect(w.apply(ctx, { operationId: 'race', suffix: [] })).rejects.toThrow(/suffix/);
  expect((await c.context(ctx)).messages.slice(-2)).toEqual([user('source'), user('concurrent')]);
  expect((await rows(c)).filter((e) => e.kind === 'pi-freehand.native-edit')).toHaveLength(0);
});

it('keeps fork files and receipt IDs independent; never accepts the parent’s envelope on a child', async () => {
  const { dir, c, w, original, baseFile } = await fixture();
  const first = await w.apply(ctx, { operationId: 'same', suffix: [] });
  const child = await c.fork(original.id, { ownership: { kind: 'ownerless' } }, ctx);
  const cw = new NativeEditWriter(dir, child);
  await cw.initialize(ctx);
  const childFile = await get(cw),
    raw = await rows(child),
    parentFile = await readFile(w.path);
  expect(childFile.items[0].message.content).toBe('source');
  await writeFile(cw.path, JSON.stringify(baseFile));
  await expect(cw.apply(ctx, { operationId: 'same', suffix: [] })).rejects.toThrow(/envelope/);
  expect(await rows(child)).toEqual(raw);
  childFile.items[0].message.content = 'child';
  await writeFile(cw.path, JSON.stringify(childFile));
  expect(await cw.apply(ctx, { operationId: 'same', suffix: [] })).not.toBe(first);
  expect(await readFile(w.path)).toEqual(parentFile);
  expect((await c.context(ctx)).messages.at(-1)).toEqual(user('edited'));
  expect((await child.context(ctx)).messages.at(-1)).toEqual(user('child'));
});

it('recovers a parent intent without inheriting it or replacing the child file', async () => {
  let stop = true;
  const { dir, c, w } = await fixture((p) => {
    if (p === 'after-commit' && stop) throw new Error('simulated stop');
  });
  const op = { operationId: 'fork-window', suffix: [] };
  await expect(w.apply(ctx, op)).rejects.toThrow(/simulated stop/);
  const parentEntry = (await rows(c)).at(-1)!;
  const child = await c.fork(parentEntry.id, { ownership: { kind: 'ownerless' } }, ctx);
  const cw = new NativeEditWriter(dir, child);
  await cw.initialize(ctx);
  const file = await get(cw);
  expect(file.items[0].message.content).toBe('edited');
  file.items[0].message.content = 'child-only';
  const pendingChild = JSON.stringify(file);
  await writeFile(cw.path, pendingChild);
  stop = false;
  await w.recover(ctx);
  expect(await readFile(cw.path, 'utf8')).toBe(pendingChild);
  expect(await w.apply(ctx, op)).toBe(parentEntry.id);
  await cw.apply(ctx, op);
  expect((await c.context(ctx)).messages.at(-1)).toEqual(user('edited'));
  expect((await child.context(ctx)).messages.at(-1)).toEqual(user('child-only'));
});

it('recovers a sole committed reset on the next idle admission, but preserves dirty old bytes', async () => {
  const { c, w, original } = await fixture();
  await w.apply(ctx, { operationId: 'edit-before-reset', suffix: [] });
  const clean = await readFile(w.path);
  await c.reset('handoff', ctx); // simulate process exit after native placement, before publication
  const stale = JSON.parse(clean.toString());
  stale.items[0].message.content = 'late edit of discarded history';
  const dirty = JSON.stringify(stale);
  await writeFile(w.path, dirty);
  const accepted = await rows(c);
  await expect(w.reconcileIdle(ctx, 'next')).rejects.toThrow();
  expect(await rows(c)).toEqual(accepted);
  expect(await readFile(w.path, 'utf8')).toBe(dirty);
  await writeFile(w.path, clean);
  await w.reconcileIdle(ctx, 'next');
  expect(await get(w)).toMatchObject({ baseEntry: accepted.at(-1)!.id, items: [{ message: { role: 'user' } }] });
  expect((await c.context(ctx, { at: original.id })).messages.at(-1)).toEqual(user('source'));
  expect(await rows(c)).toEqual(accepted);
});
