import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { SessionHost } from '../host.js';
import { resolveConfig, type RunConfig } from '../config.js';
import { budgetModels, type Limits } from './budget.js';
export type Job = { directory: string; workspace: string; provider: string; model: string; profile: RunConfig['profile']; thinking: string; prompt: string; limits: Limits };
export async function runJob(job: Job, supplied?: import('@earendil-works/pi-ai/models').Models) {
  // Retain only provider-resolution access to the keys; ordinary child Bash gets no API-key environment variables.
  const keys: Record<string, string | undefined> = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  if (!supplied) { delete process.env.OPENAI_API_KEY; delete process.env.ANTHROPIC_API_KEY; }
  const configured = createModels({ authContext: { env: async (name) => keys[name], fileExists: async () => false } });
  if (!supplied) { configured.setProvider(openaiProvider()); configured.setProvider(anthropicProvider()); }
  const base = supplied ?? configured;
  const limited = budgetModels(base, job.limits, (event) => appendFileSync(join(job.directory, 'dispatches.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 }));
  const config = await resolveConfig({ profile: job.profile, provider: job.provider, model: job.model, thinking: job.thinking, cwd: job.workspace, maxTurns: job.limits.maxTurns });
  const host = await SessionHost.open({ directory: join(job.directory, 'session'), config, models: limited.models,
    onReport: (report) => appendFileSync(join(job.directory, 'runtime.jsonl'), `${JSON.stringify({ kind: report.kind, error: String(report.error) })}\n`, { mode: 0o600 }),
    onMeter: (line) => console.error(line),
  });
  let timedOut = false, interrupted = false, error: string | null = null;
  let result: Awaited<ReturnType<SessionHost['wait']>> | undefined;
  const started = performance.now();
  const stop = () => { interrupted = true; void host.close().catch(() => {}); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const timer = setTimeout(() => { timedOut = true; void host.close().catch(() => {}); }, job.limits.deadlineMs);
  try {
    await host.submit(job.prompt, 'benchmark'); result = await host.wait();
    const entries = await host.entries();
    await writeFile(join(job.directory, 'transcript.json'), JSON.stringify(entries, null, 2), { mode: 0o600 });
    await writeFile(join(job.directory, 'inspection.json'), JSON.stringify(await host.inspect(), null, 2), { mode: 0o600 });
  } catch (cause) { error = String(cause); }
  finally { clearTimeout(timer); process.off('SIGINT', stop); process.off('SIGTERM', stop); await host.close(); }
  const report = { schemaVersion: 1, config, elapsedMs: Math.round(performance.now() - started), timedOut, interrupted, error,
    completed: result?.submission.status === 'done', submission: result?.submission ?? null, answer: result?.answer ?? null,
    usage: result?.usage ?? null, dispatch: limited.stats };
  await writeFile(join(job.directory, 'worker-result.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const job = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as Job;
  try { const report = await runJob(job); process.exitCode = report.completed ? 0 : 1; }
  catch (error) { console.error(String(error)); process.exitCode = 2; }
}
