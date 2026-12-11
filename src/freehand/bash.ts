import { HeadTail } from './head-tail.js';
import { mkdir, open } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';

export const SHELL_DESCRIPTION = 'Run a command with bash -lc in the working directory. Returns combined stdout/stderr and exit status. timeout_s sets a positive timeout in seconds (default 120). Timeout stops the foreground process group. The result retains at most 40,000 UTF-8 bytes or 2,000 lines from the end; complete output is saved in a session log. Detached jobs must redirect their output to files.';
export const FREEHAND_SHELL_DESCRIPTION = 'Run a command with bash -lc in the working directory. Returns combined stdout/stderr and exit status. timeout_s sets a positive timeout in seconds (default 120). Timeout stops the foreground process group. Output over 40,000 characters retains its first and last 20,000 characters with a full-log path. Detached jobs must redirect output to files.';
export const SHELL_PARAMETERS = obj({
  command: str({ minLength: 1 }),
  timeout_s: opt(int({ minimum: 1, maximum: 86_400 })),
});

/** An executable tool, intentionally separate from Experiment 001's request-only fixture. */
export function createShellTool(sessionDirectory: string | ((conversationId: number) => string), headTail = false) {
  return defineTool({
    name: 'bash', description: headTail ? FREEHAND_SHELL_DESCRIPTION : SHELL_DESCRIPTION, parameters: SHELL_PARAMETERS,
    replay: 'unsafe', executionMode: 'sequential',
    outputLimits: headTail ? { maxBytes: 180_000, maxLines: 45_000, retain: 'tail' } : { maxBytes: 40_000, maxLines: 2_000, retain: 'tail' },
    execute: async (args, api, context) => {
      if (!api.env) throw new Error('Bash requires an execution environment.');
      const directory = join(typeof sessionDirectory === 'string' ? sessionDirectory : sessionDirectory(api.conversationId), 'outputs');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // The path is durable before launching the command; shell side effects are never replayed.
      const logPath = await api.memo('shell.output-path', join(directory, `${randomUUID()}.log`), context);
      const retained = headTail ? new HeadTail() : undefined;
      const content = (): Pick<ToolExecutionResult, 'output'> => retained ? { output: [{ type: 'text' as const, text: retained.text(logPath) }] } : {};
      const log = await open(logPath, 'wx', 0o600);
      api.diagnostic({ severity: 'info', code: 'full_output', message: `Full output: ${logPath}` });
      try {
        const result = await api.env.exec(['bash', '-lc', args.command], {
          cwd: api.env.cwd, timeout: args.timeout_s ?? 120,
          onOutput: (text) => {
            // Synchronous writes avoid an unbounded in-memory queue when output is fast.
            // Do not pass outputWindow: the log must receive every byte the environment decodes.
            const bytes = Buffer.from(text);
            for (let offset = 0; offset < bytes.length;) {
              const written = writeSync(log.fd, bytes, offset);
              if (written <= 0) throw new Error('Could not write shell output log.');
              offset += written;
            }
            retained?.push(text);
            api.output(text);
          },
        }, context);
        if (!result.ok) {
          const code = result.error.code;
          api.diagnostic({ severity: 'error', code, message: code === 'timeout'
            ? `Command timed out after ${args.timeout_s ?? 120} seconds; foreground process group stopped.`
            : `Command failed: ${code}` });
          return { ...content(), isError: true, details: { logPath, error: code } };
        }
        const exitCode = result.value.exitCode;
        api.diagnostic({ severity: exitCode === 0 ? 'info' : 'error', code: 'exit_code', message: `Exit code: ${exitCode}` });
        return { ...content(), isError: exitCode !== 0, details: { logPath, exitCode } };
      } finally {
        try { await log.sync(); } finally { await log.close(); }
      }
    },
  });
}
