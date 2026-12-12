/** Differential, passive SQLite test. No private host handle, scheduler or generation. */
import { mkdtemp, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import {
  AgentDoc,
  CompactionTask,
  Harness,
  ROOT_CONVERSATION_ID as root,
  createRegistry,
  defineDoc,
  type ConversationCreateOptions,
  type ConversationId,
  type EntryId,
  type Tx,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeHost } from '../src/native-host.js';
import { runNativeCli } from '../src/native-cli.js';

// Markers make the selected entry's owner vs immediate parent visible without depending on model text.
const options = {
  version: 1,
  scope: 'conversation' as const,
  initial: () => ({ tag: 'fresh' }),
  checkpointWhen: () => true,
};
const past = defineDoc({ ...options, kind: 'audit.asof', history: 'rewindable', fork: 'asOf' });
const latest = defineDoc({ ...options, kind: 'audit.current', history: 'latest', fork: 'current' });
const local = defineDoc({ ...options, kind: 'audit.local', history: 'latest', fork: 'initial' });
const bare = async <T>(dir: string, fn: (h: Harness) => Promise<T>) => {
  const h = await Harness.open(
    await openNodeSqliteStorage(join(dir, 'native.sqlite')),
    {
      models: createModels(),
      registry: createRegistry(),
    },
    ctx,
  );
  try {
    return await fn(h);
  } finally {
    await h.close(ctx);
  }
};
const mark = async (tx: Tx, id: ConversationId, value: string) => {
  (await tx.doc(past, id)).tag = value;
  (await tx.doc(latest, id)).tag = value;
  (await tx.doc(local, id)).tag = value;
  return (await tx.appendEntry(id, { kind: 'audit.point', data: { tag: value } })).id;
};

it('compares forked historical document state on identical inputs, including an ancestor-owned point', async () => {
  const work = await mkdtemp(join(tmpdir(), 'pi-fork-compare-'));
  const seed = join(work, 'seed');
  try {
    await (
      await NativeHost.open(seed, {
        create: { workspace: work, model: 'openai/gpt-6-sol', baseUrl: 'http://127.0.0.1:9/v1' },
      })
    ).close();
    // Identical closed database and manifest for both arms. Public Pi seeds a history a preview reader might encounter.
    const at = await bare(seed, async (h) => {
      const c = (await h.conversation(root, ctx))!;
      await c.configure({ instructions: 'at-cut' }, ctx);
      const at = await c.commit((tx) => mark(tx, root, 'at-cut'), ctx);
      await c.configure({ instructions: 'late-parent' }, ctx);
      await c.commit((tx) => mark(tx, root, 'late-parent'), ctx);
      return at;
    });
    const results = [];
    for (const arm of ['stock', 'preview'] as const) {
      const dir = join(work, arm);
      await cp(seed, dir, { recursive: true });
      const fork = async (parent: ConversationId, cut: EntryId, overrides: Partial<ConversationCreateOptions> = {}) => {
        if (arm === 'stock')
          return bare(
            dir,
            async (h) =>
              (
                await (await h.conversation(parent, ctx))!.fork(
                  cut,
                  { ownership: { kind: 'ownerless' }, ...overrides },
                  ctx,
                )
              ).id,
          );
        const h = await NativeHost.open(dir);
        try {
          return (await h.fork(parent, cut, overrides)).conversationId;
        } finally {
          await h.close();
        }
      };
      const state = (id: ConversationId) =>
        bare(dir, async (h) => ({
          // Read persisted docs with Pi on *both* arms; do not claim the preview exposes a document inspector.
          historical: (await h.snapshot(past, id, ctx))?.tag,
          current: (await h.snapshot(latest, id, ctx))?.tag,
          local: (await h.snapshot(local, id, ctx))?.tag ?? 'fresh',
          instructions: (await h.snapshot(AgentDoc, id, ctx))?.instructions,
        }));
      const child = await fork(root, at);
      const first = await state(child);
      await bare(dir, async (h) => {
        await (await h.conversation(child, ctx))!.commit((tx) => mark(tx, child, 'late-child'), ctx);
      });
      const grand = await fork(child, at); // entry belongs to root; immediate parent is child
      results.push({ first, grand: await state(grand), parent: await state(root) });

      // The initializer must see the already-overridden agent. A failure after staging a
      // document write must leave neither the write nor a partially configured child.
      const agent = { instructions: 'override', maxTurns: 4 };
      const alt = await fork(root, at, {
        agent,
        init: async (tx, id) => {
          expect((await tx.doc(AgentDoc, id)).instructions).toBe('override');
          expect((await tx.doc(past, id)).tag).toBe('at-cut');
          (await tx.doc(local, id)).tag = 'init';
        },
      });
      expect(await state(alt)).toEqual({
        historical: 'at-cut', current: 'late-parent', local: 'init', instructions: 'override',
      });
      const inspect = () => runNativeCli(['inspect', '--session', dir]);
      const previous = await inspect();
      await expect(fork(root, at, {
        agent,
        init: async (tx, id) => {
          (await tx.doc(local, id)).tag = 'must-roll-back';
          throw new Error('refused initialization');
        },
      })).rejects.toThrow('refused initialization');
      expect(await inspect()).toEqual(previous);
      expect(await state(root)).toEqual(results.at(-1)!.parent);

      // Manufacture a pending native owner without starting the scheduler. This is
      // task ownership, not inheritance of a parent's task queue by the child.
      const owner = await bare(dir, async h => (await h.conversation(root, ctx))!.commit(
        tx => tx.createTask(CompactionTask, { reason: 'manual' }, { ownership: { kind: 'conversation' } }), ctx,
      ));
      const owned = await fork(root, at, {ownership: {kind: 'task', taskId: owner}});
      const afterOwned = await inspect();
      if (!afterOwned || !('conversations' in afterOwned)) throw new Error('Expected native conversations');
      expect(afterOwned.conversations.find(c => c.id === owned)?.owner).toEqual({conversationId: root, taskId: owner});

      if (arm === 'preview') {
        const args = ['fork', '--conversation', String(root), '--at', String(at), '--session', dir];
        await expect(runNativeCli([...args, '--init', 'never evaluated'])).rejects.toThrow(/Unknown option/);
        await expect(runNativeCli([...args, '--model', 'openai/nonexistent'])).rejects.toThrow(/Unknown OpenAI model/);
        await expect(fork(root, at, { agent: { compaction: { enabled: true } } })).rejects.toThrow(/automatic compaction/);
        expect(await inspect()).toEqual(afterOwned);
        const cliChild = await runNativeCli([...args, '--instructions', 'CLI override', '--model', 'openai/gpt-6-luna', '--max-turns', '3']);
        if (!cliChild || !('conversationId' in cliChild)) throw new Error('Expected fork ID');
        expect(await bare(dir, (h) => h.snapshot(AgentDoc, cliChild.conversationId, ctx))).toMatchObject({
          instructions: 'CLI override', model: { provider: 'openai', modelId: 'gpt-6-luna' }, maxTurns: 3,
        });
      }
    }
    expect(results[0]).toEqual({
      first: { historical: 'at-cut', current: 'late-parent', local: 'fresh', instructions: 'at-cut' },
      grand: { historical: 'at-cut', current: 'late-child', local: 'fresh', instructions: 'at-cut' },
      parent: {
        historical: 'late-parent',
        current: 'late-parent',
        local: 'late-parent',
        instructions: 'late-parent',
      },
    });
    expect(results[1]).toEqual(results[0]);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
