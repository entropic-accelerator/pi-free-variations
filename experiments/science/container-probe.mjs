// Container installation check only: scripted faux responses, never a provider API call.
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { runJob } from './dist/benchmark/worker.js';
const root = resolve(process.argv[2]);
for (const profile of ['baseline', 'freehand']) {
  const directory = join(root, profile), workspace = join(directory, 'workspace');
  await mkdir(workspace, { recursive: true });
  const faux = fauxProvider({ tokensPerSecond: 100000 });
  const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall('bash', { command: 'printf verified > probe.txt' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Container probe complete.'),
  ]);
  const result = await runJob({ directory, workspace, provider: 'faux', model: 'faux-1', profile, thinking: 'off',
    prompt: 'Run the local installation probe.', limits: { maxRequests: 3, maxOutputTokens: 2048, maxTurns: 3, deadlineMs: 30000, maxCostUsd: 1 } }, models);
  if (!result.completed || await readFile(join(workspace, 'probe.txt'), 'utf8') !== 'verified') throw new Error(`${profile} container probe failed`);
  console.log(`${profile}: durable session, request guard and real Bash probe passed; no paid inference`);
}
