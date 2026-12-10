#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { THINKING_LEVELS, type ThinkingLevel } from '../config.js';
import { requireModelAccess } from '../providers.js';
import { plan, runSuite, type Profile } from './runner.js';
import { TASKS } from './tasks.js';
export async function benchmarkMain(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, strict: true, options: {
    live: { type: 'boolean' }, list: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    provider: { type: 'string' }, model: { type: 'string' }, out: { type: 'string' }, profiles: { type: 'string', default: 'baseline,freehand' },
    tasks: { type: 'string', default: TASKS.map((task) => task.id).join(',') }, repetitions: { type: 'string', default: '1' }, seed: { type: 'string', default: '42' },
    thinking: { type: 'string', default: 'off' }, 'max-cost-usd': { type: 'string' }, 'max-requests': { type: 'string', default: '8' },
    'max-output-tokens': { type: 'string', default: '2048' }, 'max-turns': { type: 'string', default: '8' }, 'deadline-seconds': { type: 'string', default: '180' },
  } });
  if (values.help) { console.log(`Usage: npm run benchmark -- [--live --provider openai|anthropic --model ID --max-cost-usd USD]\n[--profiles baseline,shell,editable,freehand] [--tasks ledger,build-order,csv] [--repetitions N] [--seed N]\n[--thinking off] [--max-requests 8] [--max-output-tokens 2048] [--max-turns 8] [--deadline-seconds 180] [--out NEW_DIRECTORY]\nWithout --live: credential-free preview only. --list: list tasks. Default: six-trial baseline/freehand pilot.\nPaid runs execute unsandboxed tools. Reported-cost threshold is NOT a hard billing cap.`); return 0; }
  if (values.list) { console.log(TASKS.map((task) => `${task.id}: ${task.title}`).join('\n')); return 0; }
  const options = { tasks: values.tasks.split(','), profiles: values.profiles.split(',') as Profile[], repetitions: Number(values.repetitions), seed: Number(values.seed) };
  const trials = plan(options);
  if (!THINKING_LEVELS.includes(values.thinking as ThinkingLevel)) throw new Error('Invalid thinking level');
  const limits = { maxRequests: Number(values['max-requests']), maxOutputTokens: Number(values['max-output-tokens']), maxTurns: Number(values['max-turns']), deadlineMs: Number(values['deadline-seconds']) * 1000, maxCostUsd: Number(values['max-cost-usd'] ?? 2) };
  for (const [key, value] of Object.entries(limits)) if (!Number.isFinite(value) || value <= 0 || (key !== 'maxCostUsd' && !Number.isSafeInteger(value))) throw new Error(`Invalid limit: ${key}`);
  if (!values.live) { console.log(JSON.stringify({ previewOnly: true, trials, limits, hardDollarCap: false, next: 'Add --live --provider PROVIDER --model ID --max-cost-usd USD to authorize paid execution.' }, null, 2)); return 0; }
  if (!values.provider || !values.model || !values['max-cost-usd']) throw new Error('--live requires --provider, --model and an explicit --max-cost-usd');
  if (!['openai', 'anthropic'].includes(values.provider)) throw new Error('Supported providers: openai, anthropic');
  const key = values.provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
  if (!process.env[key]) throw new Error(`Set ${key} in your terminal environment; do not paste keys into chat. No paid requests were sent.`);
  const models = createModels({ authContext: { env: async (name) => process.env[name], fileExists: async () => false } });
  models.setProvider(openaiProvider()); models.setProvider(anthropicProvider());
  await requireModelAccess(models, values.provider, values.model);
  let directory: string;
  if (values.out) directory = resolve(values.out);
  else { const parent = resolve('experiments/results'); await mkdir(parent, { recursive: true }); directory = join(await mkdtemp(join(parent, 'pilot-')), 'run'); }
  console.error(`Paid, unsandboxed pilot: ${values.provider}/${values.model}; artifacts: ${directory}\nCost threshold $${limits.maxCostUsd}, NOT a hard bill cap. Configure provider-side spend controls if needed.`);
  const summary = await runSuite({ ...options, limits, directory, provider: values.provider, model: values.model, thinking: values.thinking as ThinkingLevel, models, live: true });
  console.log(JSON.stringify({ directory, stopped: summary.stopped, aggregates: summary.aggregates, reportedCostUsd: summary.reportedCostUsd }, null, 2));
  return summary.stopped ? 2 : summary.rows.every((row) => row.passed) ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  benchmarkMain().then((code) => { process.exitCode = code; }).catch((error: unknown) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; });
}
