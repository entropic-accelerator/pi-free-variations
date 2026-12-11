import { afterEach, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeHost } from '../src/native-host.js';
import { runNativeCli } from '../src/native-cli.js';
import { NativeAdmission } from '../src/freehand/native-admission.js';
import { createNativeScheduler } from '../src/freehand/native-scheduler.js';
import { createRequestGuard } from '../src/freehand/request-guard.js';

// Composition-level diagnostic, NOT a claim that the preview can initiate these
// operations publicly. Never loosen the preview guard to allow a summary call.
const close = [];
afterEach(async () => {
  for (const f of close.splice(0).reverse()) await f();
});
async function rig(preview) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-head-'));
  const faux = fauxProvider({ models: [{ id: 'faux-1' }, { id: 'faux-2' }], tokensPerSecond: 100000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const reports = [];
  const r = { preview, dir, faux, reports };
  close.push(async () => {
    try {
      await r.h?.close(ctx);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  r.open = async () => {
    const registry = createRegistry(),
      guard = createRequestGuard(models);
    const scheduler = createNativeScheduler({
      sessionDir: dir,
      harness: () => r.h,
      guard,
      branchFeatures: true,
    });
    if (preview) registry.install(scheduler);
    r.h = await Harness.open(
      await openNodeSqliteStorage(join(dir, 'db')),
      {
        registry,
        models: preview ? guard.models : models,
        onReport: (e) => reports.push(String(e.error)),
        settings: { retry: { enabled: false }, compaction: { enabled: false } },
      },
      ctx,
    );
    r.c = await r.h.root(ctx, {
      agent: {
        model: { provider: 'faux', modelId: 'faux-1' },
        thinkingLevel: 'off',
        instructions: 'ORIGINAL-SYSTEM',
        compaction: { enabled: false, keepRecentTokens: 1 },
        extensions: preview ? [scheduler] : [],
      },
    });
    r.admit = new NativeAdmission(r.h, dir, guard.models);
  };
  await r.open();
  r.reopen = async () => {
    await r.h.close(ctx);
    r.h = undefined;
    await r.open();
  };
  r.input = async (key) =>
    preview
      ? r.admit.submit(ctx, r.c.id, key, { kind: 'input', text: key })
      : (await r.c.submit({ type: 'input', requestId: key, content: key }, ctx)).wait(ctx);
  r.rows = async () => (await r.c.entries({ order: 'ascending' }, 128, undefined, ctx)).items;
  r.view = async (at) => (await r.c.context(ctx, at === undefined ? {} : { at })).messages;
  r.reply = (text) => faux.setResponses([fauxAssistantMessage(text)]);
  r.file = join(dir, 'sessions', String(r.c.id), 'context.json');
  r.reply('first answer');
  expect((await r.input('FIRST')).status).toBe('done');
  r.first = (await r.rows()).at(-1).id;
  r.before = await r.view(r.first);
  return r;
}

it.each(['reset', 'compact', 'configure'])(
  'records that preview has no public %s command',
  async (method) => {
    expect(typeof NativeHost.prototype[method]).toBe('undefined');
    await expect(runNativeCli([method, '--session', 'unused'])).rejects.toThrow(/Each command requires/);
  },
);

it('reset with handoff: historical views survive reopen on both cores, but stale preview edits/inputs cannot cross the head', async () => {
  for (const preview of [false, true]) {
    const r = await rig(preview);
    await r.c.reset('HANDOFF', ctx);
    await r.c.waitForIdle(ctx);
    const marker = (await r.rows()).at(-1);
    expect(marker.kind).toBe('pi.reset');
    expect(marker.head).toBe(marker.id);
    const view = await r.view(marker.id);
    expect(view).toEqual([expect.objectContaining({ role: 'user', content: 'HANDOFF' })]);
    await r.reopen();
    expect(await r.view(r.first)).toEqual(r.before);
    expect(await r.view()).toEqual(view);
    r.reply('post-reset answer');
    if (!preview) {
      await r.c.commit(
        (tx) =>
          tx.appendEntry(r.c.id, {
            kind: 'test.edit',
            edits: [
              {
                target: marker.id,
                action: 'replace',
                messages: [{ role: 'user', content: 'EDITED-HANDOFF', timestamp: 0 }],
              },
            ],
          }),
        ctx,
      );
      expect((await r.view())[0].content).toBe('EDITED-HANDOFF');
      expect((await r.input('AFTER')).status).toBe('done');
      expect(await r.view(marker.id)).toEqual(view);
    } else {
      // Lease still points to pre-reset history. Fail closed even if a user
      // has edited the old export; never reinterpret that file as a handoff edit.
      const f = JSON.parse(await readFile(r.file, 'utf8'));
      f.items[0].message.content = 'EDITED-HANDOFF';
      await writeFile(r.file, JSON.stringify(f));
      await expect(r.input('AFTER')).rejects.toThrow(/not based on the current native head/);
      expect(await r.view()).toEqual(view);
      // Fresh fork has no stale lease; the reset handoff itself is unrenderable.
      const branch = await r.admit.fork(ctx, r.c.id, marker.id);
      const result = await r.admit.submit(ctx, branch, 'fresh', { kind: 'input', text: 'AFTER' });
      expect(result.status).toBe('unanswered');
      expect(r.reports.join('\n')).toMatch(/unsupported positional system or head contribution/);
      expect(r.faux.state.callCount).toBe(1);
    }
  }
});

it('manual compaction on a nonempty prefix: stock places a real summary, preview guard denies completeSimple', async () => {
  for (const preview of [false, true]) {
    const r = await rig(preview);
    r.reply('MANUAL-SUMMARY');
    const t = await r.c.compact('Keep the explicit summary', ctx);
    const outcome = (await r.h.waitForTask(t, ctx)).state.outcome;
    await r.c.waitForIdle(ctx);
    const raw = await r.rows();
    if (!preview) {
      expect(outcome.status).toBe('completed');
      const marker = raw.find((e) => e.kind === 'pi.compaction');
      expect(marker?.data.reason).toBe('manual');
      expect(marker.head).toBeLessThan(marker.id);
      const view = await r.view(marker.id);
      expect(JSON.stringify(view[0])).toContain('MANUAL-SUMMARY');
      await r.reopen();
      expect(await r.view(marker.id)).toEqual(view);
      await r.c.commit(
        (tx) =>
          tx.appendEntry(r.c.id, {
            kind: 'test.edit',
            edits: [
              {
                target: marker.id,
                action: 'replace',
                messages: [{ role: 'user', content: 'EDITED-SUMMARY', timestamp: 0 }],
              },
            ],
          }),
        ctx,
      );
      expect((await r.view())[0].content).toBe('EDITED-SUMMARY');
      r.reply('post-compact answer');
      expect((await r.input('AFTER')).status).toBe('done');
    } else {
      expect(outcome).toMatchObject({
        status: 'faulted',
        error: { message: expect.stringContaining('completeSimple is unsupported') },
      });
      expect(raw.some((e) => e.kind === 'pi.compaction')).toBe(false);
      expect(r.faux.state.callCount).toBe(1);
      await r.reopen();
      expect(await r.view()).toEqual(r.before);
    }
    expect(await r.view(r.first)).toEqual(r.before);
  }
});

it('instruction change: stock dispatches the new positional system message, preview denies the request', async () => {
  for (const preview of [false, true]) {
    const r = await rig(preview);
    await r.c.configure({ instructions: 'CHANGED-SYSTEM' }, ctx);
    await r.reopen();
    expect((await r.c.agent(ctx)).instructions).toBe('CHANGED-SYSTEM');
    expect(await r.view(r.first)).toEqual(r.before);
    r.reply('updated answer');
    const res = await r.input('AFTER');
    const sys = (await r.view()).filter((m) => m.role === 'system');
    expect(sys.length).toBeGreaterThan(1);
    expect(JSON.stringify(sys.at(-1))).toContain('CHANGED-SYSTEM');
    expect(res.status).toBe(preview ? 'unanswered' : 'done');
    expect(r.faux.state.callCount).toBe(preview ? 1 : 2);
    if (preview) expect(r.reports.join('\n')).toMatch(/unsupported positional system or head contribution/);
  }
});

it('a model-only change without a new system message allows the next input on both cores', async () => {
  for (const preview of [false, true]) {
    const r = await rig(preview);
    await r.c.configure({ model: { provider: 'faux', modelId: 'faux-2' } }, ctx);
    await r.reopen();
    expect((await r.c.agent(ctx)).model.modelId).toBe('faux-2');
    expect(await r.view(r.first)).toEqual(r.before);
    // Apply the same logical replacement; use native ContextEdit on stock,
    // the real idle-file import on preview. No text matching in the compiler.
    if (preview) {
      const file = JSON.parse(await readFile(r.file, 'utf8'));
      file.items.find((x) => x.message.role === 'user' && x.message.content === 'FIRST').message.content =
        'REVISED';
      await writeFile(r.file, JSON.stringify(file));
    } else {
      const entry = (await r.rows()).find((e) => e.kind === 'pi.user');
      await r.c.commit(
        (tx) =>
          tx.appendEntry(r.c.id, {
            kind: 'test.edit',
            edits: [
              { target: entry.id, action: 'replace', messages: [{ ...entry.model[0], content: 'REVISED' }] },
            ],
          }),
        ctx,
      );
    }
    let dispatched;
    r.faux.setResponses([
      (request, _opts, _state, model) => {
        dispatched = {
          model: model.id,
          users: request.messages.filter((m) => m.role === 'user').map((m) => m.content),
        };
        return fauxAssistantMessage('second-model answer');
      },
    ]);
    expect((await r.input('AFTER')).status).toBe('done');
    expect(dispatched.model).toBe('faux-2');
    expect(dispatched.users).toContain('REVISED');
    expect(dispatched.users).not.toContain('FIRST');
    expect(r.faux.state.callCount).toBe(2);
    const forkModel = async (at) =>
      (await (await r.c.fork(at, { ownership: { kind: 'ownerless' } }, ctx)).agent(ctx)).model.modelId;
    expect(await forkModel(r.first)).toBe('faux-1');
    expect(await forkModel((await r.rows()).at(-1).id)).toBe('faux-2');
    expect(await r.view(r.first)).toEqual(r.before);
  }
});
