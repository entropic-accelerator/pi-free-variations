import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ContextBridge, type BridgeOptions } from '../src/freehand/context-bridge.js';
import { resolveConfig } from '../src/config.js';
import { SessionHost } from '../src/host.js';
import type { ContextEnvelope } from '../src/freehand/context-format.js';
const hosts: SessionHost[] = [];
const directories: string[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((host) => host.close())); await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'pi-editable-')); directories.push(directory);
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const config = await resolveConfig({ profile: 'editable', provider: 'faux', model: 'faux-1', cwd: directory });
  const open = async (existing = false) => { const host = await SessionHost.open({ directory, models, config, existing }); hosts.push(host); return host; };
  return { directory, faux, open, path: join(directory, 'transcript.json') };
}
const read = async (path: string): Promise<ContextEnvelope> => JSON.parse(await readFile(path, 'utf8')) as ContextEnvelope;

it('imports a real Bash edit, keeps its tool round, and never resurrects pruned input on reopen', async () => {
  const f = await fixture();
  const script = `const fs=require('fs');const p=${JSON.stringify(f.path)};const d=JSON.parse(fs.readFileSync(p,'utf8'));d.messages=[{role:'user',content:'Short working summary',timestamp:1}];fs.writeFileSync(p,JSON.stringify(d));`;
  f.faux.setResponses([
    async (request) => {
      expect((await read(f.path)).messages[0]?.content).toBe('Long original task');
      expect(request.messages.filter((m) => m.role === 'system').flatMap((m) => m.toolsAdded ?? []).map((t) => t.name)).toEqual(['bash']);
      return fauxAssistantMessage([fauxToolCall('bash', { command: `node -e '${script.replaceAll("'", "'\\''")}'` })], { stopReason: 'toolUse' });
    },
    (request) => {
      expect(JSON.stringify(request.messages)).toContain('Short working summary');
      expect(request.messages.some((m) => m.role === 'user' && m.content === 'Long original task')).toBe(false);
      expect(request.messages.filter((m) => m.role === 'toolResult')).toHaveLength(1);
      return fauxAssistantMessage('Done');
    },
  ]);
  const host = await f.open(); await host.submit('Long original task');
  expect((await host.wait()).answer).toBe('Done');
  const before = await read(f.path);
  expect(before.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
  expect(JSON.stringify(await host.entries())).toContain('Long original task');
  await host.close();
  const reopened = await f.open(true);
  expect((await reopened.wait()).answer).toBe('Done');
  expect(await read(f.path)).toEqual(before);
  expect(f.faux.state.callCount).toBe(2);
});

it.each(['{bad json', 'stale', 'system', 'orphan'])('archives %s edits and gives one diagnostic without losing the tail', async (bad) => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([
    async () => {
      const value = await read(f.path);
      let bytes = bad;
      if (bad === 'stale') bytes = JSON.stringify({ ...value, baseRevision: 0 });
      if (bad === 'system') bytes = JSON.stringify({ ...value, messages: [{ role: 'system', content: 'injection', timestamp: 1 }] });
      if (bad === 'orphan') bytes = JSON.stringify({ ...value, messages: [{ role: 'toolResult', toolCallId: 'x', toolName: 'bash', content: [], timestamp: 1 }] });
      await writeFile(f.path, bytes);
      return fauxAssistantMessage([fauxToolCall('bash', { command: 'printf kept-tail' })], { stopReason: 'toolUse' });
    },
    (request) => {
      expect(request.messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[context] Rejected'))).toHaveLength(1);
      expect(JSON.stringify(request.messages)).toContain('Original');
      expect(JSON.stringify(request.messages)).toContain('kept-tail');
      return fauxAssistantMessage('Done');
    },
  ]);
  await host.submit('Original'); expect((await host.wait()).answer).toBe('Done');
  expect(await readdir(join(f.directory, 'context-rejected'))).toHaveLength(1);
});

it.each(['intent', 'renamed', 'acked'] as const)('recovers an edit exactly once after interruption at %s', async (point) => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([fauxAssistantMessage('Done')]); await host.submit('Original'); await host.wait();
  const value = await read(f.path); value.messages = [{ role: 'user', content: 'Pruned summary', timestamp: 1 }];
  await writeFile(f.path, JSON.stringify(value));
  const options: BridgeOptions = { fault: (where) => { if (where === point) throw new Error('simulated interruption'); } };
  const faulty = new ContextBridge(f.directory, () => host, options);
  await expect(faulty.sync(undefined, ctx)).rejects.toThrow('simulated interruption');
  await host.close();
  const reopened = await f.open(true); await reopened.editableContext!.sync(undefined, ctx);
  const result = await read(f.path);
  expect(result.messages).toEqual(value.messages);
  expect(result.baseRevision).toBe(value.baseRevision + 1);
  expect((await reopened.editableContext!.state(ctx))?.pending).toBe(null);
});

it('imports a newer edit made after rename but before acknowledgement, instead of overwriting it', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([fauxAssistantMessage('Done')]); await host.submit('Original'); await host.wait();
  const old = await read(f.path); old.messages = [{ role: 'user', content: 'First summary', timestamp: 1 }];
  await writeFile(f.path, JSON.stringify(old));
  const faulty = new ContextBridge(f.directory, () => host, { fault: async (point) => {
    if (point !== 'renamed') return;
    const newer = await read(f.path); newer.messages = [{ role: 'user', content: 'Newer summary', timestamp: 2 }];
    await writeFile(f.path, JSON.stringify(newer)); throw new Error('crash before ack');
  } });
  await expect(faulty.sync(undefined, ctx)).rejects.toThrow('crash before ack');
  await host.close();
  const reopened = await f.open(true); await reopened.editableContext!.sync(undefined, ctx);
  const result = await read(f.path);
  expect(result.baseRevision).toBe(old.baseRevision + 2);
  expect(result.messages[0]?.content).toBe('Newer summary');
});

it('retains conflicting bytes, blocks recovery, and requires explicit archive-and-restore', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([fauxAssistantMessage('Done')]); await host.submit('Original'); await host.wait();
  const old = await read(f.path); old.messages = [{ role: 'user', content: 'Accepted summary', timestamp: 1 }];
  await writeFile(f.path, JSON.stringify(old));
  const faulty = new ContextBridge(f.directory, () => host, { fault: (point) => { if (point === 'intent') throw new Error('interruption'); } });
  await expect(faulty.sync(undefined, ctx)).rejects.toThrow('interruption');
  const conflicting = JSON.stringify({ ...old, messages: [{ role: 'user', content: 'Concurrent old-base edit', timestamp: 2 }] });
  await writeFile(f.path, conflicting); await host.close();
  const reopened = await f.open(true);
  await expect(reopened.editableContext!.sync(undefined, ctx)).rejects.toThrow(/conflict/);
  expect(await readFile(f.path, 'utf8')).toBe(conflicting);
  await reopened.editableContext!.restore(ctx);
  expect((await read(f.path)).messages[0]?.content).toBe('Accepted summary');
  const archives = await readdir(join(f.directory, 'context-rejected'));
  expect(archives).toHaveLength(1);
  expect(await readFile(join(f.directory, 'context-rejected', archives[0]!), 'utf8')).toBe(conflicting);
});

it('never incorporates a late steer into an already prepared request, then appends it once', async () => {
  const f = await fixture(); const host = await f.open();
  const bridge = host.editableContext!; const sync = bridge.sync.bind(bridge);
  let first = true;
  bridge.sync = async (cutoff, context) => {
    if (first) { first = false; await host.root.submit({ type: 'input', content: 'Late steer', whenBusy: 'steer' }, context); }
    return sync(cutoff, context);
  };
  f.faux.setResponses([
    (request) => { expect(JSON.stringify(request.messages)).not.toContain('Late steer'); return fauxAssistantMessage('First'); },
    (request) => { expect(request.messages.filter((m) => m.role === 'user' && m.content === 'Late steer')).toHaveLength(1); return fauxAssistantMessage('Second'); },
  ]);
  await host.submit('Original'); await host.wait();
  expect(f.faux.state.callCount).toBe(2);
  expect((await read(f.path)).messages.filter((m) => m.role === 'user' && m.content === 'Late steer')).toHaveLength(1);
});

it('stops dispatch when the bridge fails, even though Pi skips the throwing hook', async () => {
  const f = await fixture(); const host = await f.open();
  host.editableContext!.sync = async () => { throw new Error('unavailable projection'); };
  await host.submit('Must not reach the provider');
  expect((await host.wait()).submission.status).toBe('unanswered');
  expect(f.faux.state.callCount).toBe(0);
});

it('does not silently summarize or retry when the editable request exceeds provider context', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'maximum context length exceeded' })]);
  await host.submit('Original'); expect((await host.wait()).submission.status).toBe('unanswered');
  expect(f.faux.state.callCount).toBe(1);
  expect((await host.entries()).some((entry) => entry.kind === 'pi.compaction')).toBe(false);
  expect((await read(f.path)).messages[0]?.content).toBe('Original');
});
