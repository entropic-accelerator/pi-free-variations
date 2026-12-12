import { expect, it } from 'vitest';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { runNativeCli } from '../src/native-cli.js';
import { respond } from './fixtures/native-loopback-response.js';

const FIRST = 'seed-7b173',
  SUMMARY = 'explicit-summary-fc636',
  HANDOFF = 'reset-handoff-b0c47';
const originalModel = 'gpt-6-sol',
  revisedModel = 'gpt-6-luna';
const text = (m) =>
  typeof m.content === 'string' ? m.content : m.content?.map((p) => p.text ?? '').join('');
const file = (dir, id) => join(dir, 'sessions', String(id), 'context.json');
function replaceText(m, from, to) {
  return {
    ...m,
    content:
      typeof m.content === 'string'
        ? m.content.replace(from, to)
        : m.content.map((p) => (p.type === 'text' ? { ...p, text: p.text.replace(from, to) } : p)),
  };
}

// Each test starts with identical on-disk records. Compare semantic checkpoints (rather
// than globally minted IDs on divergent arms); the preview legitimately adds receipts and
// meter messages. Commands on the preview arm use its public CLI and reopen on every call.
async function paired(run) {
  const work = await mkdtemp(join(tmpdir(), 'head-parity-'));
  const requests = [],
    replies = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const reply = replies.shift();
    if (reply === undefined) {
      res.writeHead(400);
      res.end('No reply scheduled');
      return;
    }
    if (typeof reply === 'object' && reply.overflow) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'context_length_exceeded',
            message: "Requested token count exceeds the model's maximum context length of 20000 tokens",
          },
        }),
      );
      return;
    }
    respond(res, requests.length, reply);
  });
  let h;
  try {
    const listen = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listen;
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`,
      seed = join(work, 'seed');
    const cli = (dir, op, ...args) => runNativeCli([op, '--session', dir, ...args.map(String)]);
    const { conversationId: root } = await cli(
      seed,
      'init',
      '--workspace',
      work,
      '--model',
      `openai/${originalModel}`,
      '--base-url',
      baseUrl,
      '--keep-recent-tokens',
      1,
    );
    replies.push('first answer');
    expect(
      (await cli(seed, 'input', '--conversation', root, '--request-id', FIRST, '--prompt', FIRST))
        .status,
    ).toBe('done');
    const seedRows = (await cli(seed, 'transcript', '--conversation', root)).entries;
    const initial = seedRows.at(-1).id,
      before = (await cli(seed, 'context', '--conversation', root, '--at', initial)).messages;
    const oldFile = await readFile(file(seed, root));
    expect(requests.length).toBe(1);
    const provider = openaiProvider();
    const catalog = provider
      .getModels()
      .filter((m) => [originalModel, revisedModel].includes(m.id))
      .map((m) => ({ ...m, baseUrl }));
    const models = createModels({
      authContext: {
        env: async (k) => (k === 'OPENAI_API_KEY' ? 'loopback-only' : undefined),
        fileExists: async () => false,
      },
    });
    models.setProvider({ ...provider, baseUrl, getModels: () => catalog, getAllModels: () => catalog });
    for (const preview of [false, true]) {
      const dir = join(work, preview ? 'preview' : 'stock');
      await cp(seed, dir, { recursive: true });
      const openStock = async () =>
        Harness.open(
          await openNodeSqliteStorage(join(dir, 'native.sqlite')),
          {
            registry: createRegistry(),
            models,
            settings: { retry: { enabled: false }, compaction: { enabled: false } },
          },
          ctx,
        );
      if (!preview) h = await openStock();
      const c = (id) => h.conversation(id, ctx);
      const cmd = (id, op, ...args) => cli(dir, op, '--conversation', id, ...args);
      const r = {
        preview,
        dir,
        root,
        initial,
        before,
        oldFile,
        requests,
        replies,
        async reopen() {
          if (!preview) {
            await h.close(ctx);
            h = undefined;
            h = await openStock();
          }
        },
        async input(id, key) {
          return preview
            ? cmd(id, 'input', '--request-id', key, '--prompt', key)
            : (await (await c(id)).submit({ type: 'input', requestId: key, content: key }, ctx)).wait(
                ctx,
              );
        },
        async rows(id) {
          return preview
            ? (await cmd(id, 'transcript')).entries
            : (await (await c(id)).entries({ order: 'ascending' }, 128, undefined, ctx)).items;
        },
        async view(id, at) {
          return preview
            ? (await cmd(id, 'context', ...(at === undefined ? [] : ['--at', at]))).messages
            : (await (await c(id)).context(ctx, at === undefined ? {} : { at })).messages;
        },
        async fork(at) {
          return preview
            ? (await cmd(root, 'fork', '--at', at)).conversationId
            : (await (await c(root)).fork(at, { ownership: { kind: 'ownerless' } }, ctx)).id;
        },
        async reset() {
          if (preview) await cmd(root, 'reset', '--handoff', HANDOFF);
          else {
            const conv = await c(root);
            await conv.reset(HANDOFF, ctx);
            await conv.waitForIdle(ctx);
          }
        },
        async compact(instruction) {
          if (preview) await cmd(root, 'compact', '--instructions', instruction);
          else {
            const conv = await c(root),
              id = await conv.compact(instruction, ctx);
            expect((await h.waitForTask(id, ctx)).state.outcome.status).toBe('completed');
            await conv.waitForIdle(ctx);
          }
        },
        async configure(patch) {
          const model = { provider: 'openai', modelId: patch.model };
          if (preview)
            await cmd(
              root,
              'configure',
              ...(patch.model ? ['--model', `openai/${patch.model}`] : []),
              ...(patch.instructions ? ['--instructions', patch.instructions] : []),
            );
          else
            await (
              await c(root)
            ).configure(
              {
                ...(patch.model ? { model } : {}),
                ...(patch.instructions ? { instructions: patch.instructions } : {}),
              },
              ctx,
            );
        },
        async edit(id, target, from, to) {
          if (preview) {
            const path = file(dir, id),
              envelope = JSON.parse(await readFile(path, 'utf8'));
            const items = envelope.items.filter(
              ({ message }) => message.role === 'user' && text(message).includes(from),
            );
            expect(items).toHaveLength(1);
            items[0].message = replaceText(items[0].message, from, to);
            await writeFile(path, JSON.stringify(envelope));
          } else {
            const conv = await c(id),
              view = await conv.context(ctx),
              index = view.entries.findIndex((e) => e.id === target.id);
            const msgs = view.contributions[index].map((m) =>
              m.role === 'user' && text(m).includes(from) ? replaceText(m, from, to) : m,
            );
            expect(msgs).not.toEqual(view.contributions[index]);
            await conv.commit(
              (tx) =>
                tx.appendEntry(id, {
                  kind: 'test.edit',
                  edits: [{ target: target.id, action: 'replace', messages: msgs }],
                }),
              ctx,
            );
          }
        },
      };
      expect(await r.view(root, initial)).toEqual(before);
      await run(r);
      expect(await r.view(root, initial)).toEqual(before);
      expect(replies).toEqual([]);
      if (h) {
        await h.close(ctx);
        h = undefined;
      }
    }
  } finally {
    if (h) await h.close(ctx);
    server.closeAllConnections();
    if (server.listening) await new Promise((ok) => server.close(ok));
    await rm(work, { recursive: true, force: true });
  }
}

it.each(['reset', 'compact'])(
  '%s preserves historical views and forks across a fresh head, edits and reopen',
  async (op) => {
    await paired(async (r) => {
      const { root, initial, before, requests, replies, dir } = r,
        n = requests.length;
      const label = op === 'reset' ? HANDOFF : SUMMARY,
        kind = op === 'reset' ? 'pi.reset' : 'pi.compaction';
      if (op === 'reset') {
        await r.reset();
        expect(requests.length).toBe(n);
      } else {
        const instruction = 'Retain checkpoint epsilon';
        replies.push(SUMMARY);
        await r.compact(instruction);
        expect(requests.length).toBe(n + 1);
        expect(JSON.stringify(requests.at(-1))).toContain(instruction);
      }
      const marker = (await r.rows(root)).find((e) => e.kind === kind);
      expect(marker).toBeDefined();
      if (op === 'reset') expect(marker.head).toBe(marker.id);
      else {
        expect(marker.data.reason).toBe('manual');
        expect(marker.head).toBeLessThan(marker.id);
      }
      const selected = await r.view(root, marker.id);
      expect(text(selected[0])).toContain(label);
      expect(JSON.stringify(selected)).not.toContain(FIRST);
      if (op === 'reset') expect(selected).toHaveLength(1);
      const early = await r.fork(initial),
        late = await r.fork(marker.id);
      // Native fork creation may append structural entries, but never starts generation.
      expect(await r.view(early)).toEqual(before);
      expect(await r.view(late)).toEqual(selected);
      await r.reopen();
      expect(await r.view(root, marker.id)).toEqual(selected);
      const afterControl = requests.length;
      if (r.preview) {
        // Submitting a file from the old head must not apply it to the replacement history.
        const path = file(dir, root),
          fresh = await readFile(path),
          stale = JSON.parse(r.oldFile);
        expect(JSON.parse(fresh).exportId).not.toBe(stale.exportId);
        await writeFile(path, r.oldFile);
        await expect(r.input(root, 'stale-attempt')).rejects.toThrow(/stale|envelope|base|conflict/i);
        expect(requests.length).toBe(afterControl);
        expect(await r.view(root)).toEqual(selected);
        await writeFile(path, fresh);
      }
      await r.edit(root, marker, label, 'REVISED-CHECKPOINT');
      replies.push('after edit');
      expect((await r.input(root, 'after-transition')).status).toBe('done');
      expect(JSON.stringify(requests.at(-1).input)).toContain('REVISED-CHECKPOINT');
      expect(JSON.stringify(requests.at(-1).input)).not.toContain(label);
      expect(await r.view(root, marker.id)).toEqual(selected); // unchanged raw record and pre-edit view
      expect((await r.rows(root)).find((e) => e.id === marker.id)).toEqual(marker);
      replies.push('fork answer');
      expect((await r.input(late, 'fork-followup')).status).toBe('done');
      expect(JSON.stringify(requests.at(-1).input)).toContain(label);
      expect(JSON.stringify(requests.at(-1).input)).not.toContain('REVISED-CHECKPOINT');
      await r.reopen();
      expect(await r.view(early)).toEqual(before);
      expect(await r.view(root, marker.id)).toEqual(selected);
      expect(requests.length).toBe(afterControl + 2);
      expect((await r.rows(root)).filter((e) => e.kind === 'pi.compaction')).toHaveLength(
        op === 'compact' ? 1 : 0,
      );
    });
  },
  60_000,
);

it.each([false, true])(
  'configure model with instruction change=%s: retained edits and selected configuration survive forks/reopen',
  async (withSystem) => {
    await paired(async (r) => {
      const { root, initial, before, replies, requests } = r,
        changed = 'NEW-SYSTEM-28dd';
      await r.configure({ model: revisedModel, ...(withSystem ? { instructions: changed } : {}) });
      await r.reopen();
      const first = (await r.rows(root)).find((e) => e.kind === 'pi.user');
      await r.edit(root, first, FIRST, 'REVISED-SEED');
      const n = requests.length;
      replies.push('second-model answer');
      expect((await r.input(root, 'AFTER-CONFIG')).status).toBe('done');
      expect(requests.at(-1).model).toBe(revisedModel);
      expect(JSON.stringify(requests.at(-1).input)).toContain('REVISED-SEED');
      expect(JSON.stringify(requests.at(-1).input)).not.toContain(FIRST);
      if (withSystem) {
        expect(JSON.stringify(requests.at(-1).input)).toContain(changed);
        const systems = (await r.view(root)).filter((m) => m.role === 'system');
        expect(systems.length).toBeGreaterThan(1);
        expect(JSON.stringify(systems.at(-1))).toContain(changed);
        if (r.preview) {
          const path = file(r.dir, root),
            bytes = await readFile(path),
            envelope = JSON.parse(bytes);
          expect(envelope.items.filter((i) => i.message.role === 'system')).toEqual([]);
          // Keeping the host-owned updates out of the file does not permit importing a
          // counterfeit instruction update as a new message.
          envelope.items.push({ ref: null, message: systems.at(-1) });
          await writeFile(path, JSON.stringify(envelope));
          await expect(r.input(root, 'forged-system')).rejects.toThrow(/role|system|host-owned|user/i);
          expect(requests.length).toBe(n + 1);
          await writeFile(path, bytes);
        }
        // This edit uses a base that actually contains *both* positional system entries.
        await r.edit(root, first, 'REVISED-SEED', 'EDIT-WITH-BOTH-SYSTEMS');
        replies.push('after positional edit');
        expect((await r.input(root, 'AFTER-POSITIONAL-EDIT')).status).toBe('done');
        const sent = JSON.stringify(requests.at(-1).input);
        expect(sent).toContain(changed);
        expect(sent).toContain('EDIT-WITH-BOTH-SYSTEMS');
        expect(sent).not.toContain('REVISED-SEED');
        expect((await r.view(root)).filter((m) => m.role === 'system')).toEqual(systems);
      }
      const at = (await r.rows(root)).at(-1).id,
        after = await r.view(root, at);
      const old = await r.fork(initial),
        fresh = await r.fork(at);
      expect(await r.view(old)).toEqual(before);
      expect(await r.view(fresh)).toEqual(after);
      await r.reopen();
      for (const [id, model] of [
        [old, originalModel],
        [fresh, revisedModel],
      ]) {
        replies.push('selected fork answer');
        expect((await r.input(id, 'next')).status).toBe('done');
        expect(requests.at(-1).model).toBe(model);
        if (withSystem)
          expect(JSON.stringify(requests.at(-1).input).includes(changed)).toBe(id === fresh);
      }
      expect(requests.length).toBe(n + (withSystem ? 4 : 3));
      expect(await r.view(root, at)).toEqual(after);
      expect((await r.rows(root)).filter((e) => e.kind === 'pi.compaction')).toHaveLength(0);
    });
  },
  60_000,
);

it('does not start an automatic compaction or retry on overflow', async () => {
  await paired(async ({ root, requests, replies, input, rows }) => {
    const n = requests.length;
    replies.push({ overflow: true });
    const result = await input(root, 'too-many-tokens');
    expect(result).toMatchObject({ status: 'unanswered', reason: 'model_error' });
    expect(JSON.stringify(result)).toContain('maximum context length');
    expect(requests.length).toBe(n + 1);
    expect((await rows(root)).some((e) => e.kind === 'pi.compaction')).toBe(false);
  });
}, 60_000);
