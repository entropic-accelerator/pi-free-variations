import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { TASKS, taskById } from '../src/benchmark/tasks.js';
import { grade, cleanEnvironment, snapshotSolution } from '../src/benchmark/grade.js';
import { budgetModels, type Limits } from '../src/benchmark/budget.js';
import { plan, runSuite, dispatchMetrics, executeWorker } from '../src/benchmark/runner.js';
import { runJob, type Job } from '../src/benchmark/worker.js';
import { benchmarkMain } from '../src/benchmark/cli.js';

beforeAll(() => { execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json']); }, 30_000);
const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
async function temporary() { const dir = await mkdtemp(join(tmpdir(), 'benchmark-test-')); directories.push(dir); return dir; }
const limits: Limits = { maxRequests: 8, maxOutputTokens: 2048, maxTurns: 8, deadlineMs: 10_000, maxCostUsd: 2 };
function fauxModels() { const faux = fauxProvider({ tokensPerSecond: 100_000 }); const models = createModels(); models.setProvider(faux.provider); return { faux, models }; }
const solutions: Record<string, string> = {
  ledger: `export function netByAccount(records) {
    if (!Array.isArray(records)) throw new TypeError();
    const seen = new Map(), totals = new Map();
    for (const r of records) {
      if (!r || typeof r.id !== 'string' || !r.id || typeof r.account !== 'string' || !r.account || !Number.isSafeInteger(r.cents)) throw new TypeError();
      if (seen.has(r.id)) { const old = seen.get(r.id); if (old.account !== r.account || old.cents !== r.cents) throw new Error(); continue; }
      seen.set(r.id, r); const total = (totals.get(r.account) ?? 0) + r.cents;
      if (!Number.isSafeInteger(total)) throw new RangeError(); totals.set(r.account,total);
    }
    return [...totals].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  }`,
  'build-order': `export function planBuild(graph, targets) {
    const needed = new Set(); function visit(n) { if (!Object.hasOwn(graph,n)) throw new RangeError(); if (needed.has(n)) return; needed.add(n); graph[n].forEach(visit); } targets.forEach(visit);
    const result = []; while (needed.size) { const n = [...needed].filter(n => graph[n].every(d => !needed.has(d))).sort()[0]; if (n === undefined) throw new Error(); needed.delete(n); result.push(n); } return result;
  }`,
  csv: `export function parseCSV(text) {
    if (text === '') return []; const rows = []; let row = [], field = '', state = 'start';
    for (let i=0;i<text.length;i++) {
      const c=text[i];
      if (state === 'quoted') { if(c === '"') { if(text[i+1] === '"') { field+='"';i++; } else state='closed'; } else field+=c; continue; }
      if (c === ',' || c === '\\n' || c === '\\r') {
        row.push(field);field='';state='start'; if(c!==',') { if(c==='\\r' && text[++i]!=='\\n') throw new SyntaxError(); rows.push(row);row=[]; } continue;
      }
      if (state === 'closed') throw new SyntaxError();
      if(c==='"') { if(state!=='start') throw new SyntaxError(); state='quoted'; } else {field+=c;state='plain';}
    }
    if(state==='quoted') throw new SyntaxError();
    if(row.length || field || state!=='start' || text.endsWith(',')) { row.push(field);rows.push(row); } return rows;
  }`,
};

describe('independent functional grading', () => {
  for (const task of TASKS) it(`scores correct and incorrect ${task.id} implementations`, async () => {
    expect((await grade(task, 123, solutions[task.id]!)).passed).toBe(true);
    expect((await grade(task, 123, task.starter)).passed).toBe(false);
    expect(task.cases(123)).toEqual(task.cases(123));
    expect(task.cases(124)).not.toEqual(task.cases(123));
  });
  it('fails empty exit, wrong exports, mutated inputs, noisy loops, and hangs', async () => {
    const task = taskById('ledger');
    expect((await grade(task, 1, 'process.exit(0)')).passed).toBe(false);
    expect((await grade(task, 1, 'export const wrong = 1')).passed).toBe(false);
    expect((await grade(task, 1, solutions.ledger!.replace('const seen =', 'records.reverse(); const seen ='))).passed).toBe(false);
    expect((await grade(task, 1, 'import {writeSync} from "node:fs"; while(true) writeSync(1,"spam".repeat(10000))')).fatal).toMatch(/output limit/);
    expect((await grade(task, 1, 'while(true) {}', 100)).fatal).toMatch(/deadline/);
  });
  it('copies only a bounded regular candidate; does not trust local tests or expose API env', async () => {
    const dir = await temporary(); await writeFile(join(dir, 'solution.mjs'), solutions.ledger!); await writeFile(join(dir, 'example.test.mjs'), 'process.exit(0)');
    vi.stubEnv('OPENAI_API_KEY', 'dummy-benchmark-test-key'); vi.stubEnv('ANTHROPIC_API_KEY', 'dummy-benchmark-test-key');
    expect(cleanEnvironment().OPENAI_API_KEY).toBeUndefined();
    expect((await grade(taskById('ledger'), 1, await snapshotSolution(dir))).passed).toBe(true);
    await rm(join(dir, 'solution.mjs')); await symlink(join(dir, 'example.test.mjs'), join(dir, 'solution.mjs'));
    await expect(snapshotSolution(dir)).rejects.toThrow();
    await rm(join(dir, 'solution.mjs')); await writeFile(join(dir, 'solution.mjs'), 'x'.repeat(256001)); await expect(snapshotSolution(dir)).rejects.toThrow(/256,000/);
  });
});

describe('paired experiment planning and budgets', () => {
  it('counterbalances profile order and preserves identical task inputs and cases within each pair', () => {
    const options = { tasks: TASKS.map((t) => t.id), profiles: ['baseline', 'freehand'] as const, repetitions: 2, seed: 42 };
    const trials = plan({ ...options, profiles: [...options.profiles] }); expect(trials).toHaveLength(12);
    expect(plan({ ...options, profiles: [...options.profiles] })).toEqual(trials);
    for (let i = 0; i < trials.length; i += 2) {
      expect(trials[i]!.inputHash).toBe(trials[i + 1]!.inputHash); expect(trials[i]!.casesHash).toBe(trials[i + 1]!.casesHash); expect(trials[i]!.seed).toBe(trials[i + 1]!.seed);
      if (i) expect(trials[i]!.profile).not.toBe(trials[i - 2]!.profile);
    }
    expect(() => plan({ ...options, profiles: ['baseline', 'baseline'] })).toThrow();
  });
  it('counts compaction-style completeSimple calls and clamps every output budget', async () => {
    const { faux, models } = fauxModels(); faux.setResponses([fauxAssistantMessage('first'), fauxAssistantMessage('second')]);
    const spy = vi.spyOn(models, 'streamSimple'), events: unknown[] = [];
    const limited = budgetModels(models, { ...limits, maxRequests: 2, maxOutputTokens: 7 }, (e) => events.push(e)); const model = models.getModel('faux', 'faux-1')!;
    await limited.models.completeSimple(model, { messages: [] }, { maxTokens: 100 });
    await limited.models.streamSimple(model, { messages: [] }).result();
    expect(spy.mock.calls.map((args) => args[2]?.maxTokens)).toEqual([7, 7]);
    expect(() => limited.models.streamSimple(model, { messages: [] })).toThrow(/request_limit/);
    expect(faux.state.callCount).toBe(2); expect(events).toHaveLength(4);
  });
  it('stops before another dispatch at the reported-cost threshold; blocks bypass APIs', async () => {
    const { models } = fauxModels(); const response = fauxAssistantMessage('done');
    response.usage = { ...response.usage, cost: { ...response.usage.cost, total: 1, totalFromProvider: true } };
    const spy = vi.spyOn(models, 'streamSimple').mockImplementation(() => { const stream = createAssistantMessageEventStream(); stream.end(response); return stream; });
    const limited = budgetModels(models, { ...limits, maxCostUsd: 0.5 }, () => {}); const model = models.getModel('faux', 'faux-1')!;
    await limited.models.completeSimple(model, { messages: [] });
    expect(() => limited.models.streamSimple(model, { messages: [] })).toThrow(/cost_threshold/); expect(spy).toHaveBeenCalledTimes(1);
    const other = budgetModels(models, limits, () => {}); expect(() => other.models.stream(model, { messages: [] })).toThrow(/unsupported_dispatch/);
    expect(dispatchMetrics([{ kind: 'start', ordinal: 1, at: '', estimatedContextTokens: 10 }]).accountingIncomplete).toBe(true);
  });
  it('keeps preview credential-free and requires explicit paid options', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await benchmarkMain([])).toBe(0);
    await expect(benchmarkMain(['--live', '--provider', 'openai', '--model', 'gpt-6.3-astra'])).rejects.toThrow(/explicit --max-cost-usd/);
    vi.stubEnv('OPENAI_API_KEY', '');
    await expect(benchmarkMain(['--live', '--provider', 'openai', '--model', 'gpt-6.3-astra', '--max-cost-usd', '2'])).rejects.toThrow(/No paid requests/);
  });
});

it('runs a real Bash fix with a faux model, grades all four profiles, and saves complete artifacts', async () => {
  const parent = await temporary(); const { models } = fauxModels();
  const summary = await runSuite({ directory: join(parent, 'run'), provider: 'faux', model: 'faux-1', thinking: 'off', limits,
    tasks: ['ledger'], profiles: ['baseline', 'shell', 'editable', 'freehand'], repetitions: 1, seed: 42, models, live: false,
    execute: async (job) => {
      const { faux, models } = fauxModels();
      faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: `cat > solution.mjs <<'SOLUTION'\n${solutions.ledger}\nSOLUTION`, timeout_s: 5 })], { stopReason: 'toolUse' }), fauxAssistantMessage('Fixed.')]);
      const result = await runJob(job, models); return { code: result.completed ? 0 : 1, signal: null, backstop: false, interrupted: false };
    },
  });
  expect(summary.rows.map((row) => row.passed)).toEqual([true, true, true, true]); expect(summary.live).toBe(false);
  expect(summary.rows.every((row) => row.modelDispatches === 2 && row.toolCalls === 1)).toBe(true);
  expect(summary.rows.find((row) => row.profile === 'freehand')!.auditKinds['pi-freehand.meter']).toBe(2);
  const manifest = JSON.parse(await readFile(join(parent, 'run/manifest.json'), 'utf8'));
  expect(manifest.source.hash).toMatch(/^[a-f0-9]{64}$/); expect(manifest.hardDollarCap).toBe(false);
  expect(await readFile(join(parent, 'run/summary.md'), 'utf8')).toContain('1 / 1');
}, 20_000);

it('pauses a timed-out worker without another model dispatch', async () => {
  const directory = await temporary(), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const { faux, models } = fauxModels(); faux.setResponses([fauxAssistantMessage([fauxToolCall('bash', { command: 'sleep 30', timeout_s: 60 })], { stopReason: 'toolUse' })]);
  const job: Job = { directory, workspace, provider: 'faux', model: 'faux-1', profile: 'freehand', thinking: 'off', prompt: 'test', limits: { ...limits, deadlineMs: 200 } };
  const result = await runJob(job, models); expect(result.timedOut).toBe(true); expect(faux.state.callCount).toBeLessThanOrEqual(1);
});

it('exercises the standalone subprocess and preserves a failed startup without making model requests', async () => {
  const directory = await temporary(), workspace = join(directory, 'workspace'); await mkdir(workspace);
  const job: Job = { directory, workspace, provider: 'not-a-provider', model: 'not-a-model', profile: 'freehand', thinking: 'off', prompt: 'test', limits };
  await writeFile(join(directory, 'job.json'), JSON.stringify(job));
  const execution = await executeWorker(job); expect(execution.code).toBe(2);
  expect(await readFile(join(directory, 'worker.stderr.log'), 'utf8')).toContain('Unknown model');
  await expect(readFile(join(directory, 'dispatches.jsonl'))).rejects.toThrow(/ENOENT/);
});

it('stops the suite after a killed worker leaves uncertain accounting and refuses to overwrite the run', async () => {
  const parent = await temporary(), { models } = fauxModels(); let executions = 0;
  const options = { directory: join(parent, 'run'), provider: 'faux', model: 'faux-1', thinking: 'off' as const, limits,
    tasks: ['ledger'], profiles: ['baseline', 'freehand'] as ('baseline' | 'freehand')[], repetitions: 1, seed: 42, models, live: false,
    execute: async (job: Job) => { executions++; await writeFile(join(job.directory, 'dispatches.jsonl'), JSON.stringify({ kind: 'start', ordinal: 1, at: '', estimatedContextTokens: 10 }) + '\n'); return { code: null, signal: 'SIGKILL', backstop: true, interrupted: false }; },
  };
  const summary = await runSuite(options); expect(summary.stopped).toBe('incomplete_cost_accounting'); expect(summary.rows).toHaveLength(1);
  expect(summary.rows[0]!.accountingIncomplete).toBe(true); expect(summary.rows[0]!.passed).toBe(false);
  await expect(runSuite(options)).rejects.toThrow(/EEXIST/); expect(executions).toBe(1);
});
