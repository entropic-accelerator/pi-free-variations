#!/usr/bin/env node
/** Staged CLI for native sessions. Separate entry point until the backend is ready. */
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import { NativeHost } from './native-host.js';

const commands = {
  init: ['workspace', 'model', 'base-url', 'keep-recent-tokens'],
  reset: ['conversation', 'handoff'],
  configure: ['conversation', 'instructions', 'model'],
  compact: ['conversation', 'instructions'],
  inspect: [],
  transcript: ['conversation', 'at'],
  context: ['conversation', 'at'],
  fork: ['conversation', 'at', 'instructions', 'model', 'max-turns'],
  input: ['conversation', 'request-id', 'prompt'],
  continue: ['conversation', 'request-id'],
  resume: ['conversation', 'request-id'],
} as const;
const usage = `Native FreeHand (loopback integration only)\nEach command requires --session DIR.\n${Object.entries(
  commands,
)
  .map(
    ([c, opts]) =>
      `  ${c} ${opts.map((o) => ((['context', 'transcript'].includes(c) && o === 'at') || ['instructions', 'handoff', 'keep-recent-tokens'].includes(o) || (['configure', 'fork'].includes(c) && o === 'model') || o === 'max-turns' ? `[--${o} VALUE]` : `--${o} VALUE`)).join(' ')}`,
  )
  .join('\n')}`;
export async function runNativeCli(args: string[]) {
  const [command, ...rest] = args;
  if (!command || !Object.hasOwn(commands, command)) throw new Error(usage);
  const options: Record<string, { type: 'string' }> = {};
  for (const k of ['session', ...commands[command as keyof typeof commands]]) options[k] = { type: 'string' };
  const { values } = parseArgs({ args: rest, options, strict: true, allowPositionals: false });
  const arg = (k: string) => {
    const v = values[k];
    if (typeof v !== 'string' || !v.trim()) throw new Error(`Expected --${k}.`);
    return v;
  };
  const id = (k: string) => {
    const s = arg(k);
    const n = Number(s);
    if (!/^[1-9]\d*$/.test(s) || !Number.isSafeInteger(n))
      throw new Error(`Expected positive integer --${k}.`);
    return n;
  };
  const dir = arg('session');
  if (command === 'init') {
    const h = await NativeHost.open(dir, {
      create: {
        workspace: arg('workspace'),
        model: arg('model'),
        baseUrl: arg('base-url'),
        ...(values['keep-recent-tokens'] === undefined ? {} : { keepRecentTokens: id('keep-recent-tokens') }),
      },
    });
    try {
      return { conversationId: ROOT_CONVERSATION_ID };
    } finally {
      await h.close();
    }
  }
  const h = await NativeHost.open(dir, {
    readOnly: ['inspect', 'context', 'transcript'].includes(command),
  });
  try {
    switch (command) {
      case 'inspect':
        return await h.inspect();
      case 'transcript':
        return await h.transcript(id('conversation'), values.at === undefined ? undefined : id('at'));
      case 'context':
        return await h.context(id('conversation'), values.at === undefined ? undefined : id('at'));
      case 'compact':
        return await h.compact(id('conversation'), values.instructions);
      case 'configure':
        return await h.configure(id('conversation'), {
          ...(values.instructions === undefined ? {} : { instructions: values.instructions }),
          ...(values.model === undefined ? {} : { model: arg('model') }),
        });
      case 'reset':
        return await h.reset(id('conversation'), values.handoff);
      case 'fork': {
        const providerModel = values.model === undefined ? undefined : arg('model');
        if (providerModel !== undefined && !/^openai\/[^/]+$/.test(providerModel))
          throw new Error('Expected --model openai/<catalog-id>.');
        return await h.fork(id('conversation'), id('at'), {
          agent: {
            ...(values.instructions === undefined ? {} : { instructions: values.instructions }),
            ...(providerModel === undefined ? {} : { model: { provider: 'openai', modelId: providerModel.slice(7) } }),
            ...(values['max-turns'] === undefined ? {} : { maxTurns: id('max-turns') }),
          },
        });
      }
      case 'input':
        return await h.input(id('conversation'), arg('request-id'), arg('prompt'));
      case 'continue':
        return await h.continue(id('conversation'), arg('request-id'));
      case 'resume':
        return await h.resume(id('conversation'), arg('request-id'));
      default:
        throw new Error(usage);
    }
  } finally {
    await h.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.slice(2).join(' ') === '--help') console.log(usage);
  else
    runNativeCli(process.argv.slice(2)).then(
      (v) => console.log(JSON.stringify(v)),
      (e) => {
        console.error(e instanceof Error ? e.message : String(e));
        process.exitCode = 1;
      },
    );
}
