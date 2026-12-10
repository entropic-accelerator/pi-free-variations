#!/usr/bin/env node
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolveConfig } from './config.js';
import { SessionHost } from './host.js';
import { createHostModels, requireModelAccess } from './providers.js';

export const HELP = `Usage:
  pi-freehand run --session DIR --provider openai|anthropic --model ID --prompt TEXT
                 [--cwd DIR] [--thinking off|minimal|low|medium|high|xhigh]
                 [--max-turns N] [--request-id ID] [--profile baseline|shell|editable|freehand]
  pi-freehand resume --session DIR
  pi-freehand inspect --session DIR
  pi-freehand transcript --session DIR
  pi-freehand context-restore --session DIR
  pi-freehand models [--provider openai|anthropic]

Each session holds one task. Repeating run with the same configuration and input
returns the existing submission. Resume never resubmits the input.
SIGINT/SIGTERM pause unfinished work for resume. After a hard crash, allow 30s
for the session writer lock to expire. Shell commands run with your permissions.
Profiles: baseline (four coding tools), shell (Bash), editable (experimental
Bash + guarded editable context), freehand (adds meter, images, head/tail
output, and one edit-specific provider-rejection rollback).
context-restore archives the file and restores the committed working view;
it does not reset immutable history or roll back a provider-rejected revision.
`;

export async function main(args = process.argv.slice(2)): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      session: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' },
      prompt: { type: 'string' }, cwd: { type: 'string' }, profile: { type: 'string' },
      thinking: { type: 'string' }, 'max-turns': { type: 'string' }, 'request-id': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || args.length === 0) { process.stdout.write(HELP); return 0; }
  const [command] = positionals;
  if (positionals.length !== 1 || !['run', 'resume', 'inspect', 'transcript', 'context-restore', 'models'].includes(command ?? '')) {
    throw new Error('Expected run, resume, inspect, transcript, context-restore, or models. Use --help for usage.');
  }
  const models = createHostModels();
  if (command === 'models') {
    if (Object.keys(values).some((key) => key !== 'provider')) throw new Error('models accepts only --provider.');
    const providers = models.getProviders().filter((p) => values.provider === undefined || p.id === values.provider);
    if (!providers.length) throw new Error(`Unknown provider: ${values.provider}`);
    const catalog = await Promise.all(providers.map(async (p) => ({
      provider: p.id, configured: (await models.checkAuth(p.id)) !== undefined,
      models: models.getModels(p.id).map((m) => ({ id: m.id, reasoning: m.reasoning, contextWindow: m.contextWindow })),
    })));
    process.stdout.write(`${JSON.stringify(catalog, null, 2)}\n`);
    return 0;
  }
  if (!values.session?.trim()) throw new Error('--session is required.');
  if (command !== 'run' && Object.keys(values).some((key) => key !== 'session')) {
    throw new Error('Resume/inspect/transcript/context-restore use stored configuration; only --session is accepted.');
  }
  if (command === 'run' && (!values.provider || !values.model || !values.prompt?.trim())) {
    throw new Error('run requires --provider, --model, and a nonempty --prompt.');
  }
  const config = command === 'run' ? await resolveConfig({
    provider: values.provider!, model: values.model!,
    ...(values.profile !== undefined ? { profile: values.profile } : {}),
    ...(values.cwd !== undefined ? { cwd: values.cwd } : {}),
    ...(values.thinking !== undefined ? { thinking: values.thinking } : {}),
    ...(values['max-turns'] !== undefined ? { maxTurns: Number(values['max-turns']) } : {}),
  }) : undefined;
  if (config) await requireModelAccess(models, config.provider, config.model);
  const host = await SessionHost.open({
    directory: values.session, models, existing: command !== 'run',
    ...(config ? { config } : {}),
    onMeter: (line) => process.stderr.write(`${line}\n`),
    onReport: (report) => process.stderr.write(`[runtime] ${report.kind}: ${String(report.error)}\n`),
  });
  let interrupted = 0;
  const stop = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = signal === 'SIGINT' ? 130 : 143;
    process.stderr.write(`Pausing session; resume with --session ${JSON.stringify(host.directory)}\n`);
    void host.close().catch((error: unknown) => process.stderr.write(`Close failed: ${String(error)}\n`));
  };
  const onInt = () => stop('SIGINT');
  const onTerm = () => stop('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    if (command === 'context-restore') {
      if (!host.editableContext) throw new Error('This session has no editable context.');
      await host.editableContext.restore(BACKGROUND_CONTEXT);
      process.stdout.write('Archived the context file and restored the committed working view.\n');
      return 0;
    }
    if (command === 'inspect') {
      process.stdout.write(`${JSON.stringify(await host.inspect(), null, 2)}\n`);
      return 0;
    }
    if (command === 'transcript') {
      process.stdout.write(`${JSON.stringify(await host.entries(), null, 2)}\n`);
      return 0;
    }
    if (command === 'resume') await requireModelAccess(models, host.manifest.config.provider, host.manifest.config.model);
    if (command === 'run') await host.submit(values.prompt!, values['request-id']);
    process.stderr.write(`Session: ${host.directory}\n`);
    const result = await host.wait();
    if (result.submission.status !== 'done') {
      process.stderr.write(`Input unanswered: ${JSON.stringify(result.submission)}\n`);
      return 1;
    }
    process.stdout.write(`${result.answer}\n`);
    process.stderr.write(`Usage: ${JSON.stringify(result.usage)}\n`);
    return 0;
  } catch (error) {
    if (interrupted) return interrupted;
    throw error;
  } finally {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    await host.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
