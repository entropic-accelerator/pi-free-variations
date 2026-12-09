import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { runSmoke, smokeMain, verifySmoke } from '../src/smoke.js';
import { requireModelAccess } from '../src/providers.js';
import type { EntryRecord } from '@earendil-works/pi-durable';

const parents: string[] = [];
afterEach(async () => { await Promise.all(parents.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function setup() {
  const parent = await mkdtemp(join(tmpdir(), 'smoke-test-')); parents.push(parent);
  const directory = join(parent, 'run');
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels(); models.setProvider(faux.provider);
  return { directory, faux, models, options: { directory, models, provider: 'faux', model: 'faux-1' } };
}

describe('tool-call smoke verifier', () => {
  it('passes only with paired tool evidence, a real output file, and a correct final answer', async () => {
    const s = await setup();
    s.faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: "shasum -a 256 challenge.txt | awk '{print $1}' | tee answer.txt", timeout_s: 5 })], { stopReason: 'toolUse' }),
      (request) => {
        const result = request.messages.find((m) => m.role === 'toolResult');
        const text = result?.role === 'toolResult' ? result.content.flatMap((p) => p.type === 'text' ? [p.text] : []).join('') : '';
        const digest = text.match(/[a-f0-9]{64}/)?.[0];
        if (!digest) throw new Error('No digest returned from tool');
        return fauxAssistantMessage(digest);
      },
    ]);
    const report = await runSmoke(s.options);
    expect(report.passed).toBe(true);
    expect(s.faux.state.callCount).toBe(2);
    expect(report.verification.evidence).not.toBeNull();
    const input = JSON.parse(await readFile(join(s.directory, 'smoke-input.json'), 'utf8')) as { expected: string };
    const entries = JSON.parse(await readFile(join(s.directory, 'transcript.json'), 'utf8')) as EntryRecord[];
    const finalId = report.verification.finalEntryId;
    // Neither a claimed answer nor an orphaned/misordered result is execution proof.
    expect(verifySmoke(entries.filter((e) => e.kind !== 'pi.tool-result'), input.expected, input.expected, finalId).passed).toBe(false);
    expect(verifySmoke(entries.filter((e) => e.id !== report.verification.evidence!.callEntryId), input.expected, input.expected, finalId).passed).toBe(false);
    expect(verifySmoke([...entries].reverse(), input.expected, input.expected, finalId).passed).toBe(false);
    expect(verifySmoke(entries, input.expected, 'wrong', finalId).passed).toBe(false);
    expect(verifySmoke(entries, input.expected, input.expected, null).passed).toBe(false);
  });

  it('fails even if a model claims success and the output file is planted without a tool call', async () => {
    const s = await setup();
    s.faux.setResponses([async () => {
      const input = JSON.parse(await readFile(join(s.directory, 'smoke-input.json'), 'utf8')) as { expected: string };
      await writeFile(join(s.directory, 'workspace/answer.txt'), input.expected);
      return fauxAssistantMessage(input.expected);
    }]);
    const report = await runSmoke(s.options);
    expect(report.passed).toBe(false);
    expect(report.verification.checks.outputFileCorrect).toBe(true);
    expect(report.verification.checks.bashCallCommitted).toBe(false);
  });

  it('records failure and pauses when the wall-clock deadline expires', async () => {
    const s = await setup();
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 30' })], { stopReason: 'toolUse' })]);
    const report = await runSmoke({ ...s.options, deadlineMs: 100 });
    expect(report.passed).toBe(false);
    expect(report.timedOut).toBe(true);
    expect(JSON.parse(await readFile(join(s.directory, 'report.json'), 'utf8')).timedOut).toBe(true);
    expect(s.faux.state.callCount).toBeLessThanOrEqual(1); // inspection must not restart inference
  });

  it('does not overwrite an existing run directory', async () => {
    const s = await setup();
    s.faux.setResponses([fauxAssistantMessage('No tools')]);
    await runSmoke(s.options);
    await expect(runSmoke(s.options)).rejects.toThrow(/EEXIST/);
    expect(s.faux.state.callCount).toBe(1);
  });
});

it('requires explicit opt-in before accessing live providers', async () => {
  await expect(smokeMain(['--provider', 'openai', '--model', 'gpt-6-sol'])).rejects.toThrow(/--live/);
});

it('checks credentials and model IDs without sending requests or exposing secrets', async () => {
  const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
  models.setProvider(openaiProvider());
  await expect(requireModelAccess(models, 'openai', 'gpt-6-sol')).rejects.toThrow(/OPENAI_API_KEY/);
  await expect(requireModelAccess(models, 'openai', 'not-a-model')).rejects.toThrow(/Unknown model/);
  await expect(requireModelAccess(models, 'unknown', 'test')).rejects.toThrow(/Unknown provider/);
});
