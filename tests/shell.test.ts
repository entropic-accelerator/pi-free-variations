import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { SessionHost } from '../src/host.js';
import { resolveConfig } from '../src/config.js';

const paths: string[] = [];
const hosts: SessionHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
  await Promise.all(paths.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), 'shell-test-')); paths.push(cwd);
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const config = await resolveConfig({ profile: 'shell', provider: 'faux', model: 'faux-1', cwd });
  const host = await SessionHost.open({ directory: join(cwd, 'session'), models, config }); hosts.push(host);
  return { cwd, faux, models, host };
}

describe('executable shell profile', () => {
  it('offers only Bash, executes real commands sequentially, and feeds results back', async () => {
    const { cwd, faux, host } = await setup();
    faux.setResponses([
      (request) => {
        const tools = request.messages.flatMap((m) => m.role === 'system' ? m.toolsAdded ?? [] : []);
        expect(tools.map((t) => t.name)).toEqual(['bash']);
        expect(JSON.stringify(request.messages)).not.toContain('transcript.json');
        return fauxAssistantMessage([
          fauxToolCall('bash', { command: 'printf first > order.txt', timeout_s: 5 }),
          fauxToolCall('bash', { command: 'cat order.txt; printf second >> order.txt', timeout_s: 5 }),
        ], { stopReason: 'toolUse' });
      },
      (request) => {
        const results = request.messages.filter((m) => m.role === 'toolResult');
        expect(results).toHaveLength(2);
        expect(results.every((m) => !m.isError)).toBe(true);
        expect(JSON.stringify(results[1])).toContain('first');
        return fauxAssistantMessage('Finished');
      },
    ]);
    await host.submit('Run the commands');
    expect((await host.wait()).answer).toBe('Finished');
    expect(await readFile(join(cwd, 'order.txt'), 'utf8')).toBe('firstsecond');
    expect(host.manifest.runtime.compaction.enabled).toBe(false);
    expect(host.manifest.runtime.toolExecution).toBe('sequential');
    expect(JSON.stringify(await host.entries())).toContain('Full output:');
  });

  it('reports nonzero exit status and preserves both output streams in session logs', async () => {
    const { faux, host } = await setup();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'printf stdout; printf stderr >&2; exit 7' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('Handled failure'),
    ]);
    await host.submit('Test a failure'); await host.wait();
    const messages = (await host.entries()).flatMap((e) => e.model ?? []);
    const result = messages.find((m) => m.role === 'toolResult');
    expect(result?.role).toBe('toolResult');
    if (result?.role !== 'toolResult') throw new Error('No result');
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Exit code: 7');
    const details = result.details as { logPath: string };
    const log = await readFile(details.logPath, 'utf8');
    expect(log).toContain('stdout'); expect(log).toContain('stderr');
    expect(details.logPath.startsWith(host.directory)).toBe(true);
  });

  it('times out and stops a foreground descendant', async () => {
    const { faux, host } = await setup();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'printf started; sleep 30', timeout_s: 1 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('Timed out'),
    ]);
    await host.submit('Test timeout');
    const result = await host.wait();
    expect(result.answer).toBe('Timed out');
    const entries = JSON.stringify(await host.entries());
    expect(entries).toContain('started'); expect(entries).toContain('timed out after 1 seconds');
  });

  it('rejects invalid timeout before launching the shell', async () => {
    const { cwd, faux, host } = await setup();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'touch should-not-exist', timeout_s: 0 })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('Rejected'),
    ]);
    await host.submit('Test validation'); await host.wait();
    await expect(readFile(join(cwd, 'should-not-exist'))).rejects.toThrow();
    expect(JSON.stringify(await host.entries())).toContain('invalid');
  });

  it('retains a bounded tail while preserving the full output in a log', async () => {
    const { faux, host } = await setup();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'printf "%060000d" 0; printf END' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('Done'),
    ]);
    await host.submit('Test output bounds'); await host.wait();
    const result = (await host.entries()).flatMap((e) => e.model ?? []).find((m) => m.role === 'toolResult');
    if (result?.role !== 'toolResult') throw new Error('No tool result');
    expect(JSON.stringify(result.content).length).toBeLessThan(42_000);
    expect(JSON.stringify(result.content)).toContain('END');
    const log = await readFile((result.details as { logPath: string }).logPath, 'utf8');
    expect(log.length).toBe(60_003);
  });
});

it('reopens the shell profile without replaying an interrupted side effect', async () => {
  const { cwd, faux, host, models } = await setup();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'printf x >> marker; sleep 30' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Recovered'),
  ]);
  await host.submit('Run');
  const waiting = host.wait().catch(() => undefined);
  await expect.poll(async () => readFile(join(cwd, 'marker'), 'utf8').catch(() => '')).toBe('x');
  await host.close(); await waiting;
  const reopened = await SessionHost.open({ directory: host.directory, models, existing: true }); hosts.push(reopened);
  expect((await reopened.wait()).answer).toBe('Recovered');
  expect(reopened.manifest.config.profile).toBe('shell');
  expect(await readFile(join(cwd, 'marker'), 'utf8')).toBe('x');
  expect(JSON.stringify(await reopened.entries())).toContain('interrupted');
});

it('exports all committed entries rather than just one page', async () => {
  const { host } = await setup();
  const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
  for (let index = 0; index < 105; index++) {
    await host.root.commit((tx) => tx.appendEntry(host.root.id, { kind: 'test.note', data: index }), BACKGROUND_CONTEXT);
  }
  const notes = (await host.entries()).filter((entry) => entry.kind === 'test.note');
  expect(notes.map((entry) => entry.data)).toEqual(Array.from({ length: 105 }, (_, i) => i));
});
