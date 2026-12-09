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
import { createEditableProfile } from '../src/profiles/editable.js';

beforeAll(() => { execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'], { timeout: 15_000 }); });
it.each(['intent', 'renamed', 'acked'])('recovers a real boundary task after SIGKILL at %s, without replaying Bash or duplicating context', async (point) => {
  const directory = await mkdtemp(join(tmpdir(), 'context-kill-'));
  let harness: Harness | undefined;
  try {
    const child = spawn(process.execPath, ['tests/fixtures/context-crash.mjs', directory, point], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
    let stderr = ''; child.stderr.on('data', (bytes: Buffer) => { stderr += bytes.toString(); });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on('error', reject); child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    expect(result, stderr).toEqual({ code: null, signal: 'SIGKILL' });
    const models = createModels(); const faux = fauxProvider({ tokensPerSecond: 100_000 }); models.setProvider(faux.provider);
    const guard = createRequestGuard(models);
    let root: Conversation;
    const editable = createEditableProfile(directory, () => ({ harness: harness!, root }), guard);
    const registry = createRegistry(); registry.install(editable.extension);
    harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'session.sqlite')), {
      models: guard.models, registry, env: () => new NodeExecutionEnv({ cwd: directory }),
      settings: { retry: { enabled: false }, compaction: { enabled: false }, extensions: [editable.extension] },
    }, ctx);
    root = await harness.root(ctx);
    faux.setResponses([(request) => {
      expect(request.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['Durable summary']);
      expect(request.messages.filter((m) => m.role === 'toolResult')).toHaveLength(1);
      return fauxAssistantMessage('Recovered');
    }]);
    const id = JSON.parse(await readFile(join(directory, 'input.json'), 'utf8')) as SubmissionId;
    expect((await (await harness.submission(id, ctx))!.wait(ctx)).status).toBe('done');
    await root.waitForIdle(ctx);
    const state = (await editable.bridge.state(ctx))!;
    expect(state.pending).toBe(null);
    expect(state.revision).toBe(3); // initial export, imported edit + tool round, final answer
    expect(state.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    expect(faux.state.callCount).toBe(1);
    const entries = (await root.entries({}, 100, undefined, ctx)).items;
    expect(entries.filter((e) => e.kind === 'pi.tool-result')).toHaveLength(1);
    expect(JSON.stringify(entries)).toContain('Original before crash');
  } finally { await harness?.close(ctx); await rm(directory, { recursive: true, force: true }); }
}, 15_000);
