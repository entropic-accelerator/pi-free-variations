import { constants } from 'node:fs';
import { open, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonical, digest } from '../freehand/json.js';
import { EXPORTS, type Task } from './tasks.js';

export function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(['PATH', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LANG', 'LC_ALL', 'TZ'].flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}
export async function snapshotSolution(workspace: string): Promise<string> {
  const file = await open(join(workspace, 'solution.mjs'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 256_000) throw new Error('solution.mjs must be a regular file at most 256,000 bytes');
    const buffer = Buffer.alloc(256_001); const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 256_000) throw new Error('solution.mjs grew past the size limit');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}
export async function grade(task: Task, seed: number, source: string, timeoutMs = 3000) {
  const cases = task.cases(seed);
  const directory = await mkdtemp(join(tmpdir(), 'pi-grade-'));
  try {
    const path = join(directory, 'solution.mjs'); await writeFile(path, source, { mode: 0o600 });
    const child = fork(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/benchmark/grade-driver.js' : './grade-driver.js', import.meta.url)), [], {
      cwd: directory, env: cleanEnvironment(), execArgv: ['--max-old-space-size=128'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let outputBytes = 0; let fatal: string | null = null; let received: unknown;
    const capture = (bytes: Buffer) => { outputBytes += bytes.length; if (outputBytes > 256_000) { fatal = 'Candidate output limit'; child.kill('SIGKILL'); } };
    child.stdout!.on('data', capture); child.stderr!.on('data', capture);
    child.on('message', (message: unknown) => { received = message; });
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', () => resolve()); // Drain ordinary IPC/stdout before evaluating results.
      child.once('exit', () => { if (fatal) resolve(); });
      timer = setTimeout(() => {
        fatal ??= 'Grading deadline'; child.kill('SIGKILL');
        // A descendant may hold pipes after the candidate itself has exited.
        if (child.exitCode !== null || child.signalCode !== null) resolve();
      }, timeoutMs);
      child.send({ solution: path, exportName: EXPORTS[task.id], args: cases.map((item) => item.args) });
    }).finally(() => {
      if (timer) clearTimeout(timer);
      child.stdout?.destroy(); child.stderr?.destroy(); if (child.connected) child.disconnect();
    });
    const envelope = received as { results?: { value?: unknown; error?: string; mutated?: boolean }[]; fatal?: string } | undefined;
    fatal ??= envelope?.fatal ?? (Array.isArray(envelope?.results) && envelope.results.length === cases.length ? null : 'No complete candidate results');
    const checks = cases.map((test, index) => {
      const actual = envelope?.results?.[index];
      const passed = fatal === null && actual?.mutated === false && ('error' in test.expected
        ? actual.error === test.expected.error : actual.error === undefined && canonical(actual.value) === canonical(test.expected.value));
      return { id: test.id, passed, input: test.args, expected: test.expected, actual: actual ?? null };
    });
    return { passed: checks.every((check) => check.passed), passedCases: checks.filter((check) => check.passed).length,
      totalCases: checks.length, fatal, solutionHash: digest(source), checks };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
