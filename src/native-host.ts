/** Explicit native-only host. Not installed by the shipping FreeHand profile. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { DatabaseSync, backup } from 'node:sqlite';
import { lock } from 'proper-lockfile';
import { BACKGROUND_CONTEXT as ctx, type Context } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import {
  AgentDoc,
  createRegistry,
  defineDoc,
  defineExtension,
  Harness,
  ROOT_CONVERSATION_ID,
  section,
  type ConversationCreateOptions,
  ConversationTranscript,
  type ConversationTranscriptOptions,
  type ConversationWindow,
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
} from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { hash } from './config.js';
import { createShellTool } from './freehand/bash.js';
import { nativeFilePath } from './freehand/native-export-file.js';
import { createNativeScheduler } from './freehand/native-scheduler.js';
import { createRequestGuard } from './freehand/request-guard.js';
import { createManualCompaction } from './freehand/native-compaction.js';
import { NativeAdmission } from './freehand/native-admission.js';

const FORMAT = 'pi-freehand/native-host-v2';
const DATABASE = 'native.sqlite';
const MANIFEST = 'native-host.json';
/** Programmatic creation options are trusted host code. The CLI accepts data-only agent overrides. */
export type NativeForkOptions = Partial<ConversationCreateOptions>;
export type NativeHostConfig = {
  workspace: string;
  model: string;
  baseUrl: string;
  keepRecentTokens?: number;
};
const FormatDoc = defineDoc<{ manifestHash: string }>({
  kind: 'pi-freehand.native-host',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ manifestHash: '' }),
  checkpointWhen: () => true,
});
const prompt =
  'You are a coding agent. Use bash to work, or reply without a tool call to finish. ' +
  'Your editable working context is the JSON file at "$FREEHAND_CONTEXT" in bash. Edit its items in the foreground. ' +
  'Keep the file header and source refs, message metadata, call arguments and signatures. Remove or move complete tool rounds, ' +
  'edit unsigned text, or insert a text summary as {ref:null,message:{role:"user",content:"...",timestamp:0}}. ' +
  'On image-capable models, new user items may include supported inline base64 image parts; no paths or remote URLs. ' +
  'The editing tool round is retained. The original transcript stays immutable.';

function modelsFor(config: NativeHostConfig) {
  // This entry point is for explicit loopback integration, never normal provider auth or default endpoints.
  const endpoint = new URL(config.baseUrl);
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.hostname !== '127.0.0.1' ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Native host requires an explicit http://127.0.0.1:PORT local adapter URL.');
  const provider = openaiProvider();
  if (
    config.keepRecentTokens !== undefined &&
    (!Number.isSafeInteger(config.keepRecentTokens) || config.keepRecentTokens < 1)
  )
    throw new Error('Expected a positive keepRecentTokens integer.');
  // Forked/configured conversations can select different catalog models. All
  // of them must retain the manifest's loopback transport on every reopen.
  const catalog = provider.getModels().map((m) => ({ ...m, baseUrl: config.baseUrl }));
  const model = catalog.find((m) => `openai/${m.id}` === config.model);
  if (!model) throw new Error('Unknown OpenAI model; use openai/<catalog-id>.');
  const models = createModels({
    authContext: {
      env: async (k) => (k === 'OPENAI_API_KEY' ? 'sk-loopback' : undefined),
      fileExists: async () => false,
    },
  });
  models.setProvider({
    ...provider,
    baseUrl: config.baseUrl,
    getModels: () => catalog,
    getAllModels: () => catalog,
  });
  return { models, model };
}
async function existingManifest(dir: string) {
  // Check the format marker before opening any database. Never inspect a legacy root.
  const text = await readFile(join(dir, MANIFEST), 'utf8');
  const m = JSON.parse(text);
  if (
    m.format !== FORMAT ||
    typeof m.workspace !== 'string' ||
    typeof m.model !== 'string' ||
    typeof m.baseUrl !== 'string'
  )
    throw new Error('Not a native-format FreeHand session.');
  if (!(await stat(join(dir, DATABASE))).isFile()) throw new Error('Missing native database.');
  return {
    text,
    config: {
      workspace: m.workspace as string,
      model: m.model as string,
      baseUrl: m.baseUrl as string,
      ...(m.keepRecentTokens !== undefined ? { keepRecentTokens: m.keepRecentTokens as number } : {}),
    },
  };
}

export class NativeHost {
  private readonly commands: NativeAdmission | undefined;
  private closing?: Promise<void>;
  private readonly mutating = new Set<number>();
  private constructor(
    private readonly h: Harness,
    private readonly storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>,
    directory: string,
    readOnly: boolean,
    private readonly models: Pick<ReturnType<typeof modelsFor>['models'], 'getModel'>,
    private readonly compactor: ReturnType<typeof createManualCompaction>,
    private readonly release: () => Promise<void>,
  ) {
    this.commands = readOnly ? undefined : new NativeAdmission(h, directory, models);
  }

  static async open(directory: string, options: { create?: NativeHostConfig; readOnly?: boolean } = {}) {
    const creating = options.create,
      readOnly = options.readOnly === true;
    if (creating && readOnly) throw new Error('Cannot initialize read-only.');
    if (creating) await mkdir(resolve(directory), { recursive: true, mode: 0o700 });
    const dir = await realpath(directory);
    const unlock = readOnly ? async () => {} : await lock(dir, { stale: 30_000, update: 10_000, retries: 0 });
    let db: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined,
      h: Harness | undefined,
      scratch: string | undefined;
    const cleanup = async () => {
      try {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      } finally {
        await unlock();
      }
    };
    try {
      let text: string, config: NativeHostConfig;
      if (creating) {
        if ((await readdir(dir)).length) throw new Error('Initialize a new or empty session directory.');
        config = { ...creating, workspace: await realpath(creating.workspace) };
        if (!(await stat(config.workspace)).isDirectory()) throw new Error('Expected workspace directory.');
        text = JSON.stringify({ format: FORMAT, ...config });
      } else ({ text, config } = await existingManifest(dir));
      const { models, model } = modelsFor(config);
      let path = join(dir, DATABASE);
      if (readOnly) {
        // The pinned SqliteStorage opener runs schema initialization even on an existing DB.
        // Back up a consistent read-only source (including WAL) to a private disposable DB.
        scratch = await mkdtemp(join(tmpdir(), 'pi-native-read-'));
        const source = new DatabaseSync(path, { readOnly: true });
        path = join(scratch, DATABASE);
        try {
          await backup(source, path);
        } finally {
          source.close();
        }
      }
      db = await openNodeSqliteStorage(path);
      const guard = createRequestGuard(models);
      const compactor = createManualCompaction(guard, () => h!);
      const generation = createNativeScheduler({
        sessionDir: dir,
        harness: () => h!,
        guard,
        branchFeatures: true,
      });
      // Keep the registered extension name stable for native-v2 sessions and
      // historical forks: Pi stores extension names in rewindable agent state.
      const scheduler = defineExtension({
        ...generation,
        hooks: [...(generation.hooks ?? []), ...(compactor.extension.hooks ?? [])],
      });
      const tools = defineExtension({
        name: 'pi-freehand.native-shell',
        tools: [createShellTool((id) => dirname(nativeFilePath(dir, id)), true)],
        sections: [section('runtime', () => prompt, { tag: false })],
      });
      const registry = createRegistry();
      registry.install(scheduler);
      registry.install(tools);
      h = await Harness.open(
        db,
        {
          registry,
          readOnly,
          models: guard.models,
          env: ({ cwd, conversationId }) =>
            new NodeExecutionEnv({
              cwd: cwd ?? config.workspace,
              shellEnv: { ...process.env, FREEHAND_CONTEXT: nativeFilePath(dir, conversationId) },
            }),
          settings: {
            retry: { enabled: false },
            compaction: { enabled: false },
            toolExecution: 'sequential',
          },
        },
        ctx,
      );
      if (creating) {
        await h.root(ctx, {
          agent: {
            model: { provider: model.provider, modelId: model.id },
            thinkingLevel: 'off',
            cwd: config.workspace,
            extensions: [tools, scheduler],
            tools: tools.tools!,
            modelTools: tools.tools!,
            compaction: {
              enabled: false,
              ...(config.keepRecentTokens === undefined ? {} : { keepRecentTokens: config.keepRecentTokens }),
            },
          },
          init: async (tx, id) => {
            (await tx.doc(FormatDoc, id)).manifestHash = hash(text);
          },
        });
        await writeFile(join(dir, MANIFEST), text, { flag: 'wx', mode: 0o600 });
      } else if ((await h.snapshot(FormatDoc, ROOT_CONVERSATION_ID, ctx))?.manifestHash !== hash(text))
        throw new Error('Native session manifest mismatch.');
      return new NativeHost(h, db, dir, readOnly, guard.models, compactor, cleanup);
    } catch (e) {
      try {
        if (h) await h.close(ctx);
        else if (db) await db.close(ctx);
      } finally {
        await cleanup();
      }
      throw e;
    }
  }
  close() {
    return (this.closing ??= this.h.close(ctx).finally(this.release));
  }
  private async conversation(id: number) {
    const c = await this.h.conversation(id as ConversationId, ctx);
    if (!c) throw new Error(`Unknown conversation ${id}`);
    return c;
  }
  private admission() {
    if (!this.commands) throw new Error('Read-only native host.');
    return this.commands;
  }
  /** Same-process, commit-driven watch; an offline SQLite backup is not a live source. */
  async watch(id: number, window?: ConversationWindow, context: Context = ctx) {
    if (!this.commands) throw new Error('A snapshot reader cannot follow commits; use window() for a one-time read');
    return (await this.conversation(id)).watch(context, window);
  }
  async window(id: number, window?: ConversationWindow) {
    const w = await (await this.conversation(id)).watch(ctx, window);
    try {
      return w.value;
    } finally {
      await w.stop();
    }
  }
  async transcriptRenderer(id: number, options?: ConversationTranscriptOptions) {
    const c = await this.conversation(id);
    return new ConversationTranscript((query, limit, context) => c.entries(query, limit, undefined, context), options);
  }
  async inspect() {
    const conversations: ConversationRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const p = await this.storage.scanConversations({}, 128, cursor, ctx);
      conversations.push(...p.items);
      cursor = p.next;
    } while (cursor !== undefined);
    return { conversations };
  }
  async context(id: number, at?: number) {
    const c = await this.conversation(id);
    const view = await c.context(ctx, at === undefined ? {} : { at: at as EntryId });
    return { conversationId: c.id, ...view };
  }
  /** One native ordered page. Bounds are numeric ranges (not historical entry selectors). */
  async entries(id: number, query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor?: Cursor) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Expected a positive entry page limit.');
    const c = await this.conversation(id);
    return c.entries(query, limit, cursor, ctx);
  }
  async transcript(id: number, at?: number) {
    const c = await this.conversation(id);
    const end = at as EntryId | undefined;
    if (end !== undefined && !(await this.storage.entry(c.id, end, ctx)))
      throw new Error(`Entry ${end} is not visible from conversation ${id}`);
    const query = { order: 'ascending' as const, ...(end === undefined ? {} : { maxEntryId: end }) };
    const entries: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const p = await c.entries(query, 128, cursor, ctx);
      entries.push(...p.items);
      cursor = p.next;
    } while (cursor !== undefined);
    return { conversationId: c.id, entries };
  }
  async fork(id: number, at: number, options: NativeForkOptions = {}) {
    const { ownership = { kind: 'ownerless' }, agent, init } = options;
    const conversationId = await this.admission().fork(ctx, id, at, {
      ownership,
      ...(agent === undefined ? {} : { agent }),
      // Pi applies the agent change after copying the historical state and *before* this
      // initializer in its creation transaction. A failure rolls back the whole fork.
      init: async (tx, child) => {
        if (init) await init(tx, child);
        const state = await tx.doc(AgentDoc, child);
        if (state.model && (state.model.provider !== 'openai' || !this.models.getModel('openai', state.model.modelId)))
          throw new Error('Unknown OpenAI model; use openai/<catalog-id>.');
        if (state.compaction?.enabled || Object.values(state.compaction?.modelOverrides ?? {}).some((p) => p.enabled))
          throw new Error('Native FreeHand does not enable automatic compaction.');
      },
    });
    return { conversationId };
  }
  // Serialize intent within one writer process as well as between CLI processes
  // (session lease). Different branches still drive the session-wide scheduler.
  private async mutate<T>(id: number, action: () => Promise<T>) {
    if (this.mutating.has(id)) throw new Error('Conversation is busy with another host operation');
    this.mutating.add(id);
    try {
      return await action();
    } finally {
      this.mutating.delete(id);
    }
  }
  reset(id: number, handoff?: string) {
    return this.mutate(id, async () => {
      if (handoff !== undefined && typeof handoff !== 'string') throw new Error('Expected handoff text');
      const { c, writer } = await this.admission().beforeControl(ctx, id, `reset:${randomUUID()}`);
      await c.reset(handoff, ctx);
      await c.waitForIdle(ctx);
      await writer.refreshAfterHead(ctx);
      return { conversationId: c.id, at: await c.commit((tx) => tx.latestEntryId(c.id), ctx) };
    });
  }
  compact(id: number, instructions?: string) {
    return this.mutate(id, async () => {
      if (instructions !== undefined && typeof instructions !== 'string')
        throw new Error('Expected compaction instructions');
      const { c, writer } = await this.admission().beforeControl(ctx, id, `compact:${randomUUID()}`);
      const result = await this.compactor.run(c, instructions, ctx);
      await writer.refreshAfterHead(ctx);
      return { conversationId: c.id, ...result };
    });
  }
  configure(id: number, change: { instructions?: string; model?: string }) {
    return this.mutate(id, async () => {
      if (
        (change.instructions === undefined && change.model === undefined) ||
        Object.keys(change).some((k) => k !== 'instructions' && k !== 'model') ||
        (change.instructions !== undefined && typeof change.instructions !== 'string')
      )
        throw new Error('Expected instructions and/or model');
      const modelId = change.model?.startsWith('openai/') ? change.model.slice(7) : undefined;
      if (change.model !== undefined && (!modelId || !this.models.getModel('openai', modelId)))
        throw new Error('Unknown OpenAI model; use openai/<catalog-id>.');
      const { c } = await this.admission().beforeControl(ctx, id, `configure:${randomUUID()}`);
      // configure changes the rewindable AgentDoc; the next native generation
      // emits the system delta. Do not substitute a synthetic transcript entry.
      await c.configure(
        {
          ...(modelId ? { model: { provider: 'openai', modelId } } : {}),
          ...(change.instructions !== undefined ? { instructions: change.instructions } : {}),
        },
        ctx,
      );
      return { conversationId: c.id, configured: true };
    });
  }
  input(id: number, key: string, text: string) {
    return this.mutate(id, () => this.admission().submit(ctx, id, key, { kind: 'input', text }));
  }
  continue(id: number, key: string) {
    return this.mutate(id, () => this.admission().submit(ctx, id, key, { kind: 'continue' }));
  }
  resume(id: number, key: string) {
    return this.mutate(id, () => this.admission().resume(ctx, id, key));
  }
}
