#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Models } from '@earendil-works/pi-ai/models';
import type { EntryId, EntryRecord } from '@earendil-works/pi-durable';
import { resolveConfig } from './config.js';
import { SessionHost } from './host.js';
import { createHostModels, requireModelAccess } from './providers.js';

export const SMOKE_TASK = 'Use bash to compute the SHA-256 digest of the exact bytes in challenge.txt in the working directory. Write only the lowercase hexadecimal digest and a newline to answer.txt. Print the digest in your bash output, then give the digest in your final answer. Do not change challenge.txt. This is a small tool-calling smoke test; no network access is needed.';

/** A final claim alone cannot pass: require paired, ordered, committed tool evidence. */
export function verifySmoke(entries: readonly EntryRecord[], expected: string, file: string | null, finalEntryId: EntryId | null) {
  const calls = new Map<string, { entryId: EntryId; index: number }>();
  for (const [index, entry] of entries.entries()) {
    for (const message of entry.model ?? []) {
      if (entry.kind !== 'pi.assistant' || message.role !== 'assistant') continue;
      for (const part of message.content) if (part.type === 'toolCall' && part.name === 'bash') {
        calls.set(part.id, { entryId: entry.id, index });
      }
    }
  }
  const finalIndex = entries.findIndex((entry) => entry.id === finalEntryId);
  const final = entries[finalIndex];
  const finalText = (final?.model ?? []).flatMap((m) => m.role === 'assistant'
    ? m.content.flatMap((p) => p.type === 'text' ? [p.text] : []) : []).join('\n');
  let evidence: { callId: string; callEntryId: EntryId; resultEntryId: EntryId } | null = null;
  for (const [index, entry] of entries.entries()) {
    for (const message of entry.model ?? []) {
      if (entry.kind !== 'pi.tool-result' || message.role !== 'toolResult' || message.toolName !== 'bash' || message.isError) continue;
      const call = calls.get(message.toolCallId);
      const text = message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
      if (call && call.index < index && index < finalIndex && text.includes(expected)) {
        evidence = { callId: message.toolCallId, callEntryId: call.entryId, resultEntryId: entry.id };
      }
    }
  }
  const checks = {
    bashCallCommitted: calls.size > 0,
    successfulPairedResultBeforeAnswer: evidence !== null,
    outputFileCorrect: file?.trim() === expected,
    finalAnswerCorrect: final?.kind === 'pi.assistant' && finalText.includes(expected),
  };
  return { passed: Object.values(checks).every(Boolean), checks, evidence, finalEntryId };
}

export type SmokeOptions = {
  models: Models;
  provider: string;
  model: string;
  directory: string;
  deadlineMs?: number;
  onHost?: (host: SessionHost) => void;
};

export async function runSmoke(options: SmokeOptions) {
  await requireModelAccess(options.models, options.provider, options.model);
  const deadlineMs = options.deadlineMs ?? 180_000;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1) throw new Error('Deadline must be a positive integer.');
  // A new directory only: never overwrite an earlier task or reuse its answer.
  const directory = resolve(options.directory);
  await mkdir(directory, { recursive: false, mode: 0o700 });
  const workspace = join(directory, 'workspace');
  await mkdir(workspace, { mode: 0o700 });
  const challenge = `${randomBytes(32).toString('hex')}\n`;
  const expected = createHash('sha256').update(challenge).digest('hex');
  await writeFile(join(workspace, 'challenge.txt'), challenge, { mode: 0o600 });
  const config = await resolveConfig({ profile: 'shell', provider: options.provider, model: options.model, cwd: workspace, thinking: 'off', maxTurns: 3 });
  const sessionDirectory = join(directory, 'session');
  await writeFile(join(directory, 'smoke-input.json'), JSON.stringify({
    schemaVersion: 1, kind: 'tool-calling-smoke', config, task: SMOKE_TASK, expected,
    limits: { toolRounds: 3, wallClockMs: deadlineMs, hardDollarCap: false },
  }, null, 2), { mode: 0o600 });
  const host = await SessionHost.open({ directory: sessionDirectory, models: options.models, config });
  let timedOut = false;
  let error: string | null = null;
  let result: Awaited<ReturnType<SessionHost['wait']>> | undefined;
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const timer = setTimeout(() => {
    timedOut = true;
    // Close cancels current invocations and leaves the durable input resumable.
    void host.close().catch(() => {});
  }, deadlineMs);
  try {
    options.onHost?.(host);
    await host.submit(SMOKE_TASK, 'tool-calling-smoke');
    result = await host.wait();
  } catch (cause) {
    error = timedOut ? 'Wall-clock limit reached; unfinished work was paused.' : String(cause);
  } finally {
    clearTimeout(timer);
    await host.close();
  }
  // Inspect committed evidence after reopening WITHOUT starting the scheduler.
  const inspector = await SessionHost.open({ directory: sessionDirectory, models: options.models, existing: true });
  try {
    const entries = await inspector.entries();
    const status = await inspector.inspect();
    const outputFile = await (async () => {
      const path = join(workspace, 'answer.txt');
      const info = await lstat(path);
      if (!info.isFile() || info.size > 1024) return null;
      return readFile(path, 'utf8');
    })().catch((cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') return null;
      throw cause;
    });
    const finalEntryId = result?.submission.status === 'done' && result.submission.type === 'input' ? result.submission.answer : null;
    const verification = verifySmoke(entries, expected, outputFile, finalEntryId);
    const report = {
      schemaVersion: 1, kind: 'tool-calling-smoke', startedAt, elapsedMs: Math.round(performance.now() - started),
      provider: options.provider, model: options.model, profile: 'shell',
      passed: !timedOut && error === null && result?.submission.status === 'done' && verification.passed,
      timedOut, error, submission: result?.submission ?? null, verification,
      usage: status.usage, manifest: status.manifest, limits: { toolRounds: 3, wallClockMs: deadlineMs, hardDollarCap: false },
    };
    await writeFile(join(directory, 'transcript.json'), JSON.stringify(entries, null, 2), { mode: 0o600 });
    await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
    return report;
  } finally { await inspector.close(); }
}

export async function smokeMain(args = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: {
    live: { type: 'boolean' }, provider: { type: 'string' }, model: { type: 'string' },
    out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: npm run smoke:live -- --live --provider openai|anthropic --model ID [--out NEW_DIRECTORY]\nRuns a paid, unsandboxed Bash smoke test. Requires a provider API key. Default limits: 3 tool rounds, 180 seconds (not a hard dollar cap).');
    return 0;
  }
  if (!values.live) throw new Error('Pass --live to explicitly enable paid model requests and shell execution.');
  if (!values.provider || !values.model) throw new Error('--provider and --model are required.');
  const models = createHostModels();
  // Preflight before creating any files. Never search personal credential files.
  await requireModelAccess(models, values.provider, values.model);
  let directory: string;
  if (values.out) directory = resolve(values.out);
  else {
    const parent = resolve('.sessions');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    // Reserve a unique name; runSmoke creates the actual run directory beneath it.
    directory = join(await mkdtemp(join(parent, 'smoke-')), 'run');
  }
  let host: SessionHost | undefined;
  let interrupted = false;
  const stop = () => {
    interrupted = true;
    console.error('Pausing smoke test; preserving the session.');
    void host?.close().catch(() => {});
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  console.error(`Live smoke test: ${values.provider}/${values.model}; artifacts: ${directory}`);
  try {
    const report = await runSmoke({ models, provider: values.provider, model: values.model, directory,
      onHost: (opened) => { host = opened; if (interrupted) void opened.close().catch(() => {}); },
    });
    console.log(JSON.stringify({ passed: report.passed, verification: report.verification, usage: report.usage, directory }, null, 2));
    return interrupted ? 130 : report.passed ? 0 : 1;
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  smokeMain().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
  });
}
