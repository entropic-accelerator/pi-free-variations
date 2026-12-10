import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DEFAULT_COMPACTION_POLICY, DEFAULT_RETRY_POLICY } from '@earendil-works/pi-durable';
import { FREEHAND_PROMPT } from './freehand/prompt.js';
import { FREEHAND_SHELL_DESCRIPTION } from './freehand/bash.js';
import { EDITABLE_PROMPT } from './profiles/editable.js';
import { SHELL_PROMPT } from './profiles/shell.js';
import { SHELL_DESCRIPTION, SHELL_PARAMETERS } from './freehand/bash.js';
import { BASELINE_PROMPT } from './profiles/baseline.js';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = typeof THINKING_LEVELS[number];
export type RunConfig = {
  profile: 'baseline' | 'shell' | 'editable' | 'freehand';
  provider: string;
  model: string;
  cwd: string;
  thinking: ThinkingLevel;
  maxTurns: number | null;
};
export type ConfigInput = {
  profile?: string;
  provider: string;
  model: string;
  cwd?: string;
  thinking?: string;
  maxTurns?: number;
};

export async function resolveConfig(input: ConfigInput): Promise<RunConfig> {
  if (input.profile !== undefined && !['baseline', 'shell', 'editable', 'freehand'].includes(input.profile)) {
    throw new Error('Supported profiles are baseline, shell, editable and freehand.');
  }
  if (!input.provider.trim() || !input.model.trim()) throw new Error('Provider and model must be nonempty.');
  const thinking = input.thinking ?? 'off';
  if (!THINKING_LEVELS.includes(thinking as ThinkingLevel)) throw new Error(`Invalid thinking level: ${thinking}`);
  if (input.maxTurns !== undefined && (!Number.isSafeInteger(input.maxTurns) || input.maxTurns < 1)) {
    throw new Error('maxTurns must be a positive safe integer.');
  }
  const cwd = await realpath(resolve(input.cwd ?? process.cwd()));
  if (!(await stat(cwd)).isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
  return {
    profile: (input.profile ?? 'baseline') as RunConfig['profile'], provider: input.provider, model: input.model, cwd,
    thinking: thinking as ThinkingLevel, maxTurns: input.maxTurns ?? null,
  };
}

export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Persist every host policy that affects requests or scheduling; changes require a new session.
export const RUNTIME = {
  application: 'pi-freehand/0.1.0',
  durable: '1.7.0',
  profileVersion: 1,
  promptHash: hash(BASELINE_PROMPT),
  tools: ['read', 'write', 'edit', 'bash'],
  compaction: { ...DEFAULT_COMPACTION_POLICY },
  retry: { ...DEFAULT_RETRY_POLICY },
  toolExecution: 'parallel' as const,
};

export function runtimeFor(config: RunConfig) {
  if (config.profile === 'baseline') return RUNTIME;
  if (config.profile === 'freehand') return {
    ...RUNTIME, promptHash: hash(FREEHAND_PROMPT), contextFormatVersion: 1, requestGuardVersion: 1,
    meterVersion: 1, imagePolicyVersion: 1, providerRollback: 'one-content-rejection-per-session',
    toolSchemaHash: hash(JSON.stringify({ description: FREEHAND_SHELL_DESCRIPTION, parameters: SHELL_PARAMETERS })),
    tools: ['bash'], compaction: { ...RUNTIME.compaction, enabled: false },
    retry: { ...RUNTIME.retry, enabled: false }, toolExecution: 'sequential' as const, disableContinuation: true,
  };
  if (config.profile === 'editable') return {
    ...RUNTIME, promptHash: hash(EDITABLE_PROMPT), contextFormatVersion: 1, requestGuardVersion: 1,
    toolSchemaHash: hash(JSON.stringify({ description: SHELL_DESCRIPTION, parameters: SHELL_PARAMETERS })),
    tools: ['bash'], compaction: { ...RUNTIME.compaction, enabled: false },
    retry: { ...RUNTIME.retry, enabled: false }, toolExecution: 'sequential' as const, disableContinuation: true,
  };
  if (config.profile !== 'shell') throw new Error(`Unsupported stored profile: ${String(config.profile)}`);
  return {
    ...RUNTIME,
    promptHash: hash(SHELL_PROMPT),
    toolSchemaHash: hash(JSON.stringify({ description: SHELL_DESCRIPTION, parameters: SHELL_PARAMETERS })),
    tools: ['bash'],
    compaction: { ...RUNTIME.compaction, enabled: false },
    toolExecution: 'sequential' as const,
  };
}

export function configHash(config: RunConfig): string {
  return hash(JSON.stringify({ config, runtime: runtimeFor(config) }));
}
