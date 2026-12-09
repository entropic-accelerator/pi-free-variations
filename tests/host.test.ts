import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { resolveConfig } from '../src/config.js';
import { SessionHost } from '../src/host.js';

const context = BACKGROUND_CONTEXT;
const directories: string[] = [];
const hosts: SessionHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'pi-freehand-test-'));
  directories.push(directory);
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const config = await resolveConfig({ provider: 'faux', model: 'faux-1', cwd: directory });
  const open = async (existing = false) => {
    const host = await SessionHost.open({ directory: join(directory, 'session'), models, config, existing });
    hosts.push(host);
    return host;
  };
  return { directory, faux, models, config, open };
}

describe('durable baseline host', () => {
  it('runs tools and returns a committed answer with an explicit toolset', async () => {
    const f = await fixture();
    f.faux.setResponses([
      (request) => {
        const tools = request.messages.flatMap((m) => m.role === 'system' ? m.toolsAdded ?? [] : []);
        expect(tools.map((tool) => tool.name).sort()).toEqual(['bash', 'edit', 'read', 'write']);
        return fauxAssistantMessage([fauxToolCall('bash', { command: 'printf hello > greeting.txt' })], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage('Created greeting.txt.'),
    ]);
    const host = await f.open();
    await host.submit('Create a greeting');
    const result = await host.wait();
    expect(result.submission.status).toBe('done');
    expect(result.answer).toBe('Created greeting.txt.');
    expect(await readFile(join(f.directory, 'greeting.txt'), 'utf8')).toBe('hello');
    expect((await host.inspect()).manifest.runtime.durable).toBe('1.7.0');
  });

  it('reopens an admitted input without resubmitting it', async () => {
    const f = await fixture();
    const host = await f.open();
    const id = await host.submit('Hello', 'task-1');
    // admit() alone does not start scheduling. Close before any provider request.
    expect(f.faux.state.callCount).toBe(0);
    await host.close();
    f.faux.setResponses([fauxAssistantMessage('Resumed')]);
    const reopened = await f.open(true);
    expect(await reopened.submit('Hello', 'task-1')).toBe(id);
    const result = await reopened.wait();
    expect(result.answer).toBe('Resumed');
    expect(result.submission.id).toBe(id);
    expect(f.faux.state.callCount).toBe(1);
    const entries = await reopened.root.entries({}, 100, undefined, context);
    expect(entries.items.filter((e) => e.kind === 'pi.user')).toHaveLength(1);
    await reopened.close();
    const again = await f.open(true);
    expect((await again.wait()).answer).toBe('Resumed');
    expect(f.faux.state.callCount).toBe(1);
  });

  it('rejects concurrent writers, mismatched configuration, and changed input', async () => {
    const f = await fixture();
    const host = await f.open();
    await expect(f.open(true)).rejects.toThrow(/lock/i);
    await host.submit('First');
    await expect(host.submit('Different')).rejects.toThrow(/different input/);
    await host.close();
    await expect(SessionHost.open({
      directory: host.directory, models: f.models, config: { ...f.config, thinking: 'high' }, existing: true,
    })).rejects.toThrow(/configuration mismatch/);
    // Failed opens release the lock too.
    await f.open(true);
  });

  it('does not create a session on a mistyped resume path', async () => {
    const f = await fixture();
    await expect(f.open(true)).rejects.toThrow();
  });

  it('preserves an unanswered turn-limit result without silently continuing', async () => {
    const f = await fixture();
    const host = await SessionHost.open({
      directory: join(f.directory, 'bounded'), models: f.models, config: { ...f.config, maxTurns: 1 },
    });
    hosts.push(host);
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'true' })], { stopReason: 'toolUse' })]);
    await host.submit('Work');
    expect((await host.wait()).submission.status).toBe('unanswered');
    expect(f.faux.state.callCount).toBe(1);
  });
});

it('does not replay a Bash command interrupted by close', async () => {
  const f = await fixture();
  f.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'printf x >> marker; sleep 60' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Recovered from interruption'),
  ]);
  const host = await f.open();
  await host.submit('Run a command');
  const waiting = host.wait().catch(() => undefined);
  // The external side effect proves the command started; it is not a commit receipt.
  await expect.poll(async () => readFile(join(f.directory, 'marker'), 'utf8').catch(() => '')).toBe('x');
  await host.close();
  await waiting;
  const reopened = await f.open(true);
  expect((await reopened.wait()).answer).toBe('Recovered from interruption');
  expect(await readFile(join(f.directory, 'marker'), 'utf8')).toBe('x');
  const entries = await reopened.root.entries({}, 100, undefined, context);
  expect(JSON.stringify(entries.items)).toContain('interrupted');
});
