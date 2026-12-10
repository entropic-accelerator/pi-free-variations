import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, appendFile, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Models } from '@earendil-works/pi-ai/models';
import type { EntryRecord } from '@earendil-works/pi-durable';
import { runtimeFor, type RunConfig } from '../config.js';
import { fingerprint, digest } from '../freehand/json.js';
import { requireModelAccess } from '../providers.js';
import { cleanEnvironment, grade, snapshotSolution } from './grade.js';
import { taskById, taskFiles, taskPrompt, random } from './tasks.js';
import type { Job, runJob } from './worker.js';
import type { DispatchEvent, Limits } from './budget.js';
export const PROFILES = ['baseline', 'shell', 'editable', 'freehand'] as const;
export type Profile = RunConfig['profile'];
export type PlanOptions = { tasks: string[]; profiles: Profile[]; repetitions: number; seed: number };
export type Trial = { id: string; task: string; profile: Profile; repetition: number; seed: number; inputHash: string; casesHash: string };
export function plan(options: PlanOptions): Trial[] {
  if (!options.tasks.length || !options.profiles.length || new Set(options.tasks).size !== options.tasks.length || new Set(options.profiles).size !== options.profiles.length) throw new Error('Select nonempty, unique tasks and profiles');
  if (options.profiles.some((profile) => !PROFILES.includes(profile))) throw new Error('Unknown profile');
  options.tasks.forEach(taskById);
  if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 0xffffffff || !Number.isSafeInteger(options.repetitions) || options.repetitions < 1 || options.repetitions > 100) throw new Error('Invalid seed or repetitions (1–100)');
  const rng = random(options.seed);
  const shuffle = <T>(items: T[]) => { for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [items[i], items[j]] = [items[j]!, items[i]!]; } return items; };
  const profiles = shuffle([...options.profiles]), trials: Trial[] = []; let pair = 0;
  for (let repetition = 0; repetition < options.repetitions; repetition++) {
    for (const id of shuffle([...options.tasks])) {
      const task = taskById(id), seed = (options.seed + Math.imul(++pair, 0x9e3779b9)) >>> 0;
      const inputHash = fingerprint({ files: taskFiles(task), prompt: taskPrompt(task) });
      const casesHash = fingerprint(task.cases(seed));
      for (let i = 0; i < profiles.length; i++) {
        const profile = profiles[(i + pair - 1) % profiles.length]!;
        trials.push({ id: `${String(trials.length + 1).padStart(3, '0')}-${id}-${profile}-r${repetition + 1}`, task: id, profile, repetition: repetition + 1, seed, inputHash, casesHash });
      }
    }
  }
  return trials;
}
export type Execution = { code: number | null; signal: string | null; backstop: boolean; interrupted: boolean };
export async function executeWorker(job: Job): Promise<Execution> {
  const env = cleanEnvironment();
  const key = job.provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
  if (process.env[key]) env[key] = process.env[key];
  const child = spawn(process.execPath, [fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/benchmark/worker.js' : './worker.js', import.meta.url)), join(job.directory, 'job.json')], {
    cwd: job.workspace, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Stream logs to files without retaining arbitrarily large model/tool output in parent memory.
  const { createWriteStream } = await import('node:fs');
  const stdout = createWriteStream(join(job.directory, 'worker.stdout.log'), { mode: 0o600 });
  const stderr = createWriteStream(join(job.directory, 'worker.stderr.log'), { mode: 0o600 });
  child.stdout!.pipe(stdout); child.stderr!.pipe(stderr);
  const kill = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(process.platform === 'win32' ? child.pid : -child.pid, signal); } catch { /* already exited */ } };
  let backstop = false, interrupted = false;
  let hard: NodeJS.Timeout | undefined;
  const stop = () => { kill('SIGTERM'); hard ??= setTimeout(() => kill('SIGKILL'), 5000); };
  const interrupt = () => { interrupted = true; stop(); };
  const timer = setTimeout(() => { backstop = true; stop(); }, job.limits.deadlineMs + 10_000);
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  try {
    return await new Promise<Execution>((resolve, reject) => {
      child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal, backstop, interrupted }));
      stdout.once('error', (error) => { kill('SIGKILL'); reject(error); }); stderr.once('error', (error) => { kill('SIGKILL'); reject(error); });
    });
  } finally { clearTimeout(timer); if (hard) clearTimeout(hard); process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); stdout.end(); stderr.end(); }
}
async function json<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; }
}
const save = (path: string, value: unknown) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
async function sources(directory: string) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const files = ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json'];
  async function visit(path: string, suffix: string) {
    for (const item of await readdir(join(root, path), { withFileTypes: true })) {
      if (item.isDirectory()) await visit(join(path, item.name), suffix);
      else if (item.isFile() && item.name.endsWith(suffix)) files.push(join(path, item.name));
    }
  }
  await visit('src', '.ts'); await visit('dist', '.js');
  const hashes: Record<string, string> = {};
  for (const path of files.sort()) {
    const bytes = await readFile(join(root, path)); hashes[path] = digest(bytes);
    const out = join(directory, 'harness-source', path); await mkdir(dirname(out), { recursive: true, mode: 0o700 }); await writeFile(out, bytes, { mode: 0o600 });
  }
  let revision: string | null = null, dirty: boolean | null = null;
  try { revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); dirty = !!execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(); } catch { /* exported source tree */ }
  return { hash: fingerprint(hashes), files: hashes, revision, dirty };
}
export function dispatchMetrics(events: DispatchEvent[]) {
  const starts = events.filter((event) => event.kind === 'start');
  const finishes = events.filter((event) => event.kind === 'finish');
  return { modelDispatches: starts.length, totalTokens: finishes.reduce((n, e) => n + e.usage.totalTokens, 0), inputTokens: finishes.reduce((n, e) => n + e.usage.input, 0), outputTokens: finishes.reduce((n, e) => n + e.usage.output, 0),
    cacheReadTokens: finishes.reduce((n, e) => n + e.usage.cacheRead, 0), cacheWriteTokens: finishes.reduce((n, e) => n + e.usage.cacheWrite, 0),
    reportedCostUsd: finishes.reduce((n, e) => n + e.usage.cost.total, 0), costEstimated: finishes.some((e) => e.usage.cost.totalFromProvider !== true),
    accountingIncomplete: starts.some((s) => !finishes.some((f) => f.ordinal === s.ordinal)) || finishes.some((f) => ['error', 'aborted'].includes(f.stopReason)),
    peakEstimatedContextTokens: Math.max(0, ...starts.map((s) => s.estimatedContextTokens)) };
}
export function entryMetrics(entries: EntryRecord[]) {
  const tools: Record<string, number> = {};
  for (const entry of entries) for (const message of entry.model ?? []) if (message.role === 'assistant') for (const part of message.content) if (part.type === 'toolCall') tools[part.name] = (tools[part.name] ?? 0) + 1;
  const revisions = entries.filter((e) => e.kind === 'pi-freehand.context-revision');
  const outcomes = revisions.map((e) => (e.data as { outcome?: string } | undefined)?.outcome);
  return { contextEditsAccepted: outcomes.filter((s) => s === 'accepted').length, contextEditsRejected: outcomes.filter((s) => s === 'rejected').length, contextRevisions: revisions.length,
    compactions: entries.filter((e) => e.kind === 'pi.compaction').length,
    toolCalls: Object.values(tools).reduce((a, b) => a + b, 0), tools,
    auditKinds: Object.fromEntries([...new Set(entries.map((e) => e.kind))].filter((kind) => kind.startsWith('pi-freehand.')).map((kind) => [kind, entries.filter((e) => e.kind === kind).length])) };
}
export type Row = Trial & ReturnType<typeof dispatchMetrics> & ReturnType<typeof entryMetrics> & { passed: boolean; completed: boolean; passedCases: number; totalCases: number; elapsedMs: number; providerRecovery: boolean; transcriptAvailable: boolean; timedOut: boolean; interrupted: boolean; stopReason: string | null; gradingError: string | null };
export type SuiteOptions = PlanOptions & { directory: string; provider: string; model: string; thinking: RunConfig['thinking']; limits: Limits; models: Models;
  live: boolean; execute?: (job: Job) => Promise<Execution> };
export async function runSuite(options: SuiteOptions) {
  const trials = plan(options);
  if (!options.live && !options.execute) throw new Error('Simulation requires an injected executor');
  for (const [key, value] of Object.entries(options.limits)) if (!Number.isFinite(value) || value <= 0 || (key !== 'maxCostUsd' && !Number.isSafeInteger(value))) throw new Error(`Invalid limit: ${key}`);
  const model = await requireModelAccess(options.models, options.provider, options.model);
  if (options.live && !Object.values(model.cost).some((price) => typeof price === 'number' && price > 0)) throw new Error('This pilot requires a model with nonzero catalog pricing for cost accounting');
  const directory = resolve(options.directory); await mkdir(directory, { mode: 0o700 });
  const manifest = { schemaVersion: 1, kind: 'custom-functional-pilot', live: options.live, startedAt: new Date().toISOString(),
    node: process.version, platform: process.platform, arch: process.arch, model, thinking: options.thinking, limits: options.limits, hardDollarCap: false,
    seed: options.seed, repetitions: options.repetitions, profiles: options.profiles, tasks: options.tasks, trials,
    policies: Object.fromEntries(options.profiles.map((profile) => [profile, runtimeFor({ profile } as RunConfig)])), source: await sources(directory) };
  await save(join(directory, 'manifest.json'), manifest);
  const rows: Row[] = []; let totalCost = 0; let stopped: string | null = null;
  for (const trial of trials) {
    if (totalCost >= options.limits.maxCostUsd) { stopped = 'reported_cost_threshold'; break; }
    const trialDirectory = join(directory, trial.id), workspace = join(trialDirectory, 'workspace');
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const task = taskById(trial.task);
    for (const [name, text] of Object.entries(taskFiles(task))) await writeFile(join(workspace, name), text, { mode: 0o600 });
    const job: Job = { directory: trialDirectory, workspace, profile: trial.profile, provider: options.provider, model: options.model, thinking: options.thinking,
      prompt: taskPrompt(task), limits: { ...options.limits, maxCostUsd: options.limits.maxCostUsd - totalCost } };
    await save(join(trialDirectory, 'job.json'), job);
    console.error(`[benchmark] ${trial.id} (${rows.length + 1}/${trials.length})`);
    const start = performance.now(); const execution = await (options.execute ?? executeWorker)(job);
    const elapsedMs = Math.round(performance.now() - start);
    const worker = await json<Awaited<ReturnType<typeof runJob>> | null>(join(trialDirectory, 'worker-result.json'), null);
    const entries = await json<EntryRecord[]>(join(trialDirectory, 'transcript.json'), []);
    const inspection = await json<{ recovery?: { failed: string | null }; editableContext?: unknown } | null>(join(trialDirectory, 'inspection.json'), null);
    let journal = ''; try { journal = await readFile(join(trialDirectory, 'dispatches.jsonl'), 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let corruptJournal = false;
    const events = journal.split('\n').filter(Boolean).flatMap((line): DispatchEvent[] => { try { return [JSON.parse(line) as DispatchEvent]; } catch { corruptJournal = true; return []; } });
    const usage = dispatchMetrics(events); usage.accountingIncomplete ||= corruptJournal || !worker;
    let grading: Awaited<ReturnType<typeof grade>> | null = null, gradingError: string | null = null;
    try { const source = await snapshotSolution(workspace); await writeFile(join(trialDirectory, 'graded-solution.mjs'), source, { mode: 0o600 }); grading = await grade(task, trial.seed, source); }
    catch (error) { gradingError = String(error); }
    await save(join(trialDirectory, 'grade.json'), { grading, error: gradingError });
    const row = { ...trial, passed: !!grading?.passed && !!worker?.completed && !worker.timedOut && !worker.interrupted && !worker.error && execution.code === 0 && !execution.backstop && !execution.interrupted,
      completed: worker?.completed ?? false, passedCases: grading?.passedCases ?? 0, totalCases: task.cases(trial.seed).length, elapsedMs,
      ...usage, ...entryMetrics(entries), providerRecovery: !!inspection?.recovery?.failed, transcriptAvailable: !!worker && entries.length > 0,
      timedOut: execution.backstop || worker?.timedOut === true, interrupted: execution.interrupted || worker?.interrupted === true,
      stopReason: worker?.dispatch.stopped ?? worker?.error ?? (execution.code === 0 ? null : `worker_exit_${execution.code ?? execution.signal}`), gradingError };
    rows.push(row); totalCost += usage.reportedCostUsd;
    await appendFile(join(directory, 'rows.jsonl'), `${JSON.stringify(row)}\n`, { mode: 0o600 });
    console.error(`[benchmark] ${row.passed ? 'PASS' : 'FAIL'} ${row.passedCases}/${row.totalCases} cases; ~$${row.reportedCostUsd.toFixed(6)}`);
    if (row.interrupted) { stopped = 'interrupted'; break; }
    if (usage.accountingIncomplete) { stopped = 'incomplete_cost_accounting'; break; }
  }
  const aggregates = options.profiles.map((profile) => {
    const selected = rows.filter((row) => row.profile === profile), passed = selected.filter((row) => row.passed).length;
    const cost = selected.reduce((sum, row) => sum + row.reportedCostUsd, 0);
    return { profile, trials: selected.length, passed, successRate: selected.length ? passed / selected.length : null,
      reportedCostUsd: cost, costPerSuccessUsd: passed ? cost / passed : null, elapsedMs: selected.reduce((sum, row) => sum + row.elapsedMs, 0),
      inputTokens: selected.reduce((sum, row) => sum + row.inputTokens, 0), outputTokens: selected.reduce((sum, row) => sum + row.outputTokens, 0),
      cacheReadTokens: selected.reduce((sum, row) => sum + row.cacheReadTokens, 0), cacheWriteTokens: selected.reduce((sum, row) => sum + row.cacheWriteTokens, 0) };
  });
  const summary = { schemaVersion: 1, kind: manifest.kind, live: options.live, directory, plannedTrials: trials.length, attemptedTrials: rows.length,
    stopped, reportedCostUsd: totalCost, hardDollarCap: false, aggregates, rows };
  await save(join(directory, 'summary.json'), summary);
  await writeFile(join(directory, 'summary.md'), `# Custom functional pilot\n\n${options.provider}/${options.model}; ${rows.length}/${trials.length} trials; stopped: ${stopped ?? 'no'}.\n\nNot a leaderboard or long-context benchmark. Costs may be catalog estimates, not bills.\n\n| Profile | Passed / attempted | Reported cost | Cost / success |\n|---|---:|---:|---:|\n${aggregates.map((a) => `| ${a.profile} | ${a.passed} / ${a.trials} | $${a.reportedCostUsd.toFixed(6)} | ${a.costPerSuccessUsd === null ? 'n/a' : '$' + a.costPerSuccessUsd.toFixed(6)} |`).join('\n')}\n`, { mode: 0o600 });
  return summary;
}
