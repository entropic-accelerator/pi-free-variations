import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, type Conversation, type SubmissionId } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createRequestGuard } from '../src/freehand/request-guard.js';
import { createFreehandProfile } from '../src/profiles/freehand.js';
import { MeterDoc } from '../src/freehand/meter.js';
import { RecoveryDoc } from '../src/freehand/recovery.js';
import { createEditableProfile } from '../src/profiles/editable.js';

beforeAll(() => { execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'], { timeout: 15_000 }); });
it.each(['editable', 'freehand', 'rollback'].flatMap((mode) => ['intent', 'renamed', 'acked'].map((point) => [mode, point])))('recovers %s after SIGKILL at %s without replay or duplicate context', async (mode, point) => {
  const directory = await mkdtemp(join(tmpdir(), 'context-kill-'));
  let harness: Harness | undefined;
  try {
    const child = spawn(process.execPath, ['tests/fixtures/context-crash.mjs', directory, point!, mode!], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    let stderr = ''; child.stderr.on('data', (bytes: Buffer) => { stderr += bytes.toString(); });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on('error', reject); child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(result, stderr).toEqual({ code: null, signal: 'SIGKILL' });
    const models = createModels(); const faux = fauxProvider({ tokensPerSecond: 100_000 }); models.setProvider(faux.provider);
    const guard = createRequestGuard(models);
    let root: Conversation;
    const editable = mode === 'editable' ? createEditableProfile(directory, () => ({ harness: harness!, root }), guard)
      : createFreehandProfile(directory, () => ({ harness: harness!, root }), guard);
    const registry = createRegistry(); registry.install(editable.extension);
    harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'session.sqlite')), {
      models: guard.models, registry, env: () => new NodeExecutionEnv({ cwd: directory }),
      settings: { retry: { enabled: false }, compaction: { enabled: false }, extensions: [editable.extension] },
    }, ctx);
    root = await harness.root(ctx);
    faux.setResponses([(request) => {
      expect(request.messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.startsWith('[harness]')).map((m) => m.content))
        .toEqual([mode === 'rollback' ? 'Original before crash' : 'Durable summary']);
      expect(request.messages.filter((m) => m.role === 'toolResult')).toHaveLength(1);
      return fauxAssistantMessage('Recovered');
    }]);
    const original = JSON.parse(await readFile(join(directory, 'input.json'), 'utf8')) as SubmissionId;
    const id = mode === 'rollback' ? (await editable.bridge.resumeRecovery(ctx))! : original;
    expect((await (await harness.submission(id, ctx))!.wait(ctx)).status).toBe('done');
    await root.waitForIdle(ctx);
    const state = (await editable.bridge.state(ctx))!;
    expect(state.pending).toBe(null);
    expect(state.revision, JSON.stringify((await root.entries({}, 100, undefined, ctx)).items.filter((e) => e.kind === 'pi-freehand.context-revision').map((e) => e.data))).toBe(mode === 'rollback' ? 4 : 3); // initial export, imported edit + tool round, final answer
    expect(state.messages.filter((m) => !(m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[harness]'))).map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    if (mode !== 'editable') {
      const meter = (await harness.snapshot(MeterDoc, root.id, ctx))!;
      expect(Object.values(meter.records).map((m) => m.turn)).toEqual([1, 2]);
      expect((await root.entries({}, 100, undefined, ctx)).items.filter((e) => e.kind === 'pi-freehand.meter')).toHaveLength(2);
    }
    if (mode === 'rollback') expect((await harness.snapshot(RecoveryDoc, root.id, ctx))?.continuation).toBe(id);
    expect(faux.state.callCount).toBe(1);
    const entries = (await root.entries({}, 100, undefined, ctx)).items;
    expect(entries.filter((e) => e.kind === 'pi.tool-result')).toHaveLength(1);
    expect(JSON.stringify(entries)).toContain('Original before crash');
  } finally { await harness?.close(ctx); await rm(directory, { recursive: true, force: true }); }
}, 15_000);
