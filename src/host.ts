import { mkdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { lock } from 'proper-lockfile';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  AssistantEntry, createRegistry, defineDoc, Harness, ROOT_CONVERSATION_ID,
  type Conversation, type Report, type SubmissionId,
} from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { configHash, hash, RUNTIME, runtimeFor, type RunConfig } from './config.js';
import { createRequestGuard } from './freehand/request-guard.js';
import { createFreehandProfile } from './profiles/freehand.js';
import { MeterDoc } from './freehand/meter.js';
import { RecoveryDoc, rejectsEditedHistory } from './freehand/recovery.js';
import { createEditableProfile } from './profiles/editable.js';
import type { ContextBridge } from './freehand/context-bridge.js';
import { createShellProfile } from './profiles/shell.js';
import { baselineExtensions } from './profiles/baseline.js';

const context = BACKGROUND_CONTEXT;
export type Manifest = {
  schemaVersion: 1;
  createdAt: string;
  config: RunConfig;
  configHash: string;
  runtime: ReturnType<typeof runtimeFor>;
};
type HostState = {
  manifest: Manifest | null;
  input: { requestId: string; promptHash: string; submissionId: SubmissionId } | null;
};
export const HostDoc = defineDoc<HostState>({
  kind: 'pi-freehand.host', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ manifest: null, input: null }), checkpointWhen: () => true,
});

export type OpenHostOptions = {
  directory: string;
  models: Models;
  // Required to create, optional on resume. When supplied on reopen, must match exactly.
  config?: RunConfig;
  existing?: boolean;
  onMeter?: (line: string) => void;
  onReport?: (report: Report) => void;
};

export class SessionHost {
  private closing: Promise<void> | undefined;
  private constructor(
    readonly directory: string,
    readonly harness: Harness,
    readonly root: Conversation,
    readonly manifest: Manifest,
    private readonly release: () => Promise<void>,
    readonly editableContext: ContextBridge | undefined,
  ) {}

  static async open(options: OpenHostOptions): Promise<SessionHost> {
    const requested = resolve(options.directory);
    if (options.existing) {
      // Do not create an empty database when someone mistypes a resume path.
      if (!(await stat(join(requested, 'session.sqlite'))).isFile()) throw new Error('Session database not found.');
    } else {
      await mkdir(requested, { recursive: true, mode: 0o700 });
    }
    const directory = await realpath(requested);
    // Lock the canonical directory, including during inspection and SQLite recovery.
    // On SIGKILL the heartbeat expires after 30 seconds. Do not manually remove a live lock.
    const release = await lock(directory, { stale: 30_000, update: 10_000, retries: 0 });
    let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
    let harness: Harness | undefined;
    try {
      storage = await openNodeSqliteStorage(join(directory, 'session.sqlite'));
      const registry = createRegistry();
      for (const extension of baselineExtensions) registry.install(extension);
      const shell = createShellProfile(directory);
      registry.install(shell);
      let activeProfile: RunConfig['profile'] | undefined;
      const guard = createRequestGuard(options.models, () => activeProfile !== 'baseline' && activeProfile !== 'shell');
      let root: Conversation | undefined;
      const editable = createEditableProfile(directory, () => {
        if (!harness || !root) throw new Error('Host context is not initialized.');
        return { harness, root };
      }, guard);
      registry.install(editable.extension);
      const freehand = createFreehandProfile(directory, () => {
        if (!harness || !root) throw new Error('Host context is not initialized.');
        return { harness, root };
      }, guard, options.onMeter);
      registry.install(freehand.extension);
      harness = await Harness.open(storage, {
        models: guard.models, registry,
        env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
        settings: () => ({
          extensions: baselineExtensions,
          compaction: RUNTIME.compaction, retry: activeProfile === 'editable' || activeProfile === 'freehand' ? { ...RUNTIME.retry, enabled: false } : RUNTIME.retry,
          toolExecution: RUNTIME.toolExecution,
        }),
        ...(options.onReport ? { onReport: options.onReport } : {}),
      }, context);
      const stored = await harness.snapshot(HostDoc, ROOT_CONVERSATION_ID, context);
      if (stored?.manifest) {
        const manifest = stored.manifest;
        if (manifest.schemaVersion !== 1 || manifest.configHash !== configHash(manifest.config)) {
          throw new Error('Session runtime/configuration is incompatible with this build; create a new session.');
        }
        if (options.config && configHash(options.config) !== manifest.configHash) {
          throw new Error('Session configuration mismatch; resume without overrides or use a new session.');
        }
        if (JSON.stringify(manifest.runtime) !== JSON.stringify(runtimeFor(manifest.config))) throw new Error('Session runtime mismatch.');
      } else if (options.existing || !options.config) {
        throw new Error('No initialized pi-freehand session found.');
      }
      const config = stored?.manifest?.config ?? options.config!;
      activeProfile = config.profile;
      if (!options.models.getModel(config.provider, config.model)) {
        throw new Error(`Unknown model: ${config.provider}/${config.model}`);
      }
      if (!(await stat(config.cwd)).isDirectory()) throw new Error(`Working directory is unavailable: ${config.cwd}`);
      const manifest: Manifest = stored?.manifest ?? {
        schemaVersion: 1, createdAt: new Date().toISOString(), config,
        configHash: configHash(config), runtime: runtimeFor(config),
      };
      const extensions = config.profile === 'freehand' ? [freehand.extension] : config.profile === 'editable' ? [editable.extension] : config.profile === 'shell' ? [shell] : baselineExtensions;
      const tools = config.profile === 'freehand' ? freehand.extension.tools! : config.profile === 'editable' ? editable.extension.tools! : config.profile === 'shell' ? shell.tools! : CodingTools.tools!;
      root = await harness.root(context, {
        agent: {
          model: { provider: config.provider, modelId: config.model },
          thinkingLevel: config.thinking, cwd: config.cwd,
          extensions, tools, modelTools: tools,
          maxTurns: config.maxTurns, compaction: manifest.runtime.compaction,
        },
        init: async (tx, id) => { (await tx.doc(HostDoc, id)).manifest = manifest; },
      });
      // A foreign/non-initialized root must not silently acquire host state on reopen.
      if (!(await harness.snapshot(HostDoc, root.id, context))?.manifest) throw new Error('Session has an unrecognized root.');
      return new SessionHost(directory, harness, root, manifest, release, config.profile === 'freehand' ? freehand.bridge : config.profile === 'editable' ? editable.bridge : undefined);
    } catch (error) {
      try {
        if (harness) await harness.close(context);
        else if (storage) await storage.close(context);
      } finally { await release(); }
      throw error;
    }
  }

  /** Admit the one experiment input and its recovery pointer in the SAME commit. */
  async submit(prompt: string, requestId = 'initial'): Promise<SubmissionId> {
    if (!prompt.trim() || !requestId.trim()) throw new Error('Prompt and request ID must be nonempty.');
    const promptHash = hash(prompt);
    return this.root.commit(async (tx) => {
      const state = await tx.doc(HostDoc, this.root.id);
      if (state.input) {
        if (state.input.requestId !== requestId || state.input.promptHash !== promptHash) {
          throw new Error('Session already has a different input; use a new session.');
        }
        return state.input.submissionId;
      }
      const submissionId = await this.root.admit(tx, { type: 'input', content: prompt, requestId });
      state.input = { requestId, promptHash, submissionId };
      return submissionId;
    }, context);
  }

  async wait() {
    const input = (await this.harness.snapshot(HostDoc, this.root.id, context))?.input;
    if (!input) throw new Error('Session has no submitted input. Use run first.');
    const full = this.manifest.config.profile === 'freehand';
    const continuation = full ? await this.editableContext!.resumeRecovery(context) : undefined;
    let submission = await this.harness.submission(continuation ?? input.submissionId, context);
    if (!submission) throw new Error('Stored submission is missing.');
    let settled = await submission.wait(context);
    // A submission can settle before afterRun tasks finish. Drain before exporting/closing.
    await this.root.waitForIdle(context);
    if (full && settled.status === 'unanswered' && settled.reason === 'model_error' && rejectsEditedHistory(String(settled.detail ?? ''))) {
      const next = await this.editableContext!.rollback(settled.id, context);
      if (next) {
        submission = await this.harness.submission(next, context);
        if (!submission) throw new Error('Recovery continuation is missing.');
        settled = await submission.wait(context);
        await this.root.waitForIdle(context);
      }
    }
    if (settled.status === 'done') await this.editableContext?.sync(undefined, context, full ? settled.answer : undefined);
    let answer = '';
    if (settled.status === 'done' && (settled.type === 'input' || settled.type === 'continue')) {
      const entry = await this.root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
      answer = (entry?.model ?? []).flatMap((message) => message.role === 'assistant'
        ? message.content.flatMap((part) => part.type === 'text' ? [part.text] : []) : []).join('\n');
    }
    return { submission: settled, answer, usage: await this.harness.usage(context) };
  }

  async entries() {
    const entries = [];
    let cursor;
    do {
      const page = await this.root.entries({ order: 'ascending' }, 100, cursor, context);
      entries.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    return entries;
  }

  async inspect() {
    return {
      manifest: this.manifest,
      ...(this.manifest.config.profile === 'freehand' ? {
        meter: await this.harness.snapshot(MeterDoc, this.root.id, context),
        recovery: await this.harness.snapshot(RecoveryDoc, this.root.id, context),
      } : {}),
      ...(this.editableContext ? { editableContext: await this.editableContext.state(context) } : {}),
      input: (await this.harness.snapshot(HostDoc, this.root.id, context))?.input ?? null,
      pending: await this.harness.inspect(context),
      usage: await this.harness.usage(context),
    };
  }

  /** Close pauses unfinished work for resume; it does not withdraw the input. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      try { await this.harness.close(context); }
      finally { await this.release(); }
    })();
    return this.closing;
  }
}
