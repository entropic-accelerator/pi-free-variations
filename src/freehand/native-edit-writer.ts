/** Passive native writer. No profile, task, model, or scheduler integration. */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Models } from '@earendil-works/pi-ai/models';
import type { Context } from '@earendil-works/chord/context';
import {
  defineDoc,
  defineDocFamily,
  type ContextEdit,
  type Conversation,
  type EntryId,
  type EntryRecord,
  type TaskId,
  type Tx,
} from '@earendil-works/pi-durable';
import { EditValidationError } from './context-format.js';
import { exportNativeContext } from './native-edit-compiler.js';
import { archiveRejectedFile, byteHash, nativeFilePath, publishNativeFile } from './native-export-file.js';
import { canonical, jsonCopy } from './json.js';

type Lease = { baseEntry: EntryId; baseRevision: number; exportId: string };
type WriterState = { lease: Lease | null; pending: { replaceable: string[] } | null };
// The next export is identified by an immutable cutoff + binding, not a second stored message list.
const State = defineDoc<WriterState>({
  kind: 'pi-freehand.native-writer',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ lease: null, pending: null }),
  checkpointWhen: () => true,
});
const Operation = defineDocFamily<{ entry: EntryId | null; suffix: EntryId[] }, null>({
  kind: 'pi-freehand.native-operation',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  family: true,
  initial: () => ({ entry: null, suffix: [] }),
  checkpointWhen: () => true,
});

export type NativeBoundary = { operationId: string; suffix: readonly EntryId[] };
export type WriterCheckpoint =
  | 'before-commit'
  | 'after-commit'
  | 'before-rename'
  | 'after-rename'
  | 'before-ack'
  | 'after-ack';

// At this isolated boundary the caller may identify exactly one complete editing round, not
// arbitrary intervening history. The IDs must come from trusted scheduling state, not the file.
function checkSuffix(rows: readonly EntryRecord[], ids: readonly EntryId[], branch: number) {
  if (
    rows.length !== ids.length ||
    rows.some(
      (r, i) =>
        r.id !== ids[i] || r.conversationId !== branch || r.edits !== undefined || r.head !== undefined,
    )
  ) {
    throw new Error('Unexpected native edit suffix');
  }
  if (!rows.length) return;
  const assistant = rows[0]!.model?.[0];
  if (rows[0]!.kind !== 'pi.assistant' || rows[0]!.model?.length !== 1 || assistant?.role !== 'assistant')
    throw new Error('Expected editing tool round');
  const calls = assistant.content.filter((p) => p.type === 'toolCall');
  const pending = new Map(calls.map((c) => [c.id, c.name]));
  if (!calls.length || calls.length !== pending.size) throw new Error('Invalid editing calls');
  for (const row of rows.slice(1)) {
    const msg = row.model?.[0];
    if (
      row.kind !== 'pi.tool-result' ||
      row.model?.length !== 1 ||
      msg?.role !== 'toolResult' ||
      pending.get(msg.toolCallId) !== msg.toolName ||
      !pending.delete(msg.toolCallId)
    )
      throw new Error('Unexpected editing tool result');
  }
  if (pending.size) throw new Error('Incomplete editing tool round');
}

async function candidateBytes(path: string) {
  // Trusted session root, immutable branch directory during the host's writer lease.
  for (const p of [dirname(dirname(path)), dirname(path)])
    if (!(await lstat(p)).isDirectory()) throw new Error('Invalid native branch directory');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024)
      throw new Error('Expected a regular native edit file of at most 16 MiB');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Construct once per branch under the host's exclusive session writer lease. All calls on
 * this instance serialize; an external editor must be quiescent at the filesystem boundary. */
export class NativeEditWriter {
  readonly path: string;
  private line: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly directory: string,
    private readonly conversation: Conversation,
    private readonly checkpoint?: (point: WriterCheckpoint) => void,
    private readonly models?: Pick<Models, 'getModel'>,
  ) {
    this.path = nativeFilePath(directory, conversation.id);
  }
  private serial<T>(work: () => Promise<T>) {
    const next = this.line.then(work, work);
    this.line = next.catch(() => {});
    return next;
  }
  private state(ctx: Context): Promise<WriterState> {
    return this.conversation.commit(async (tx) => jsonCopy(await tx.doc(State, this.conversation.id)), ctx);
  }
  private async snapshot(lease: Lease, ctx: Context) {
    const c = this.conversation;
    return exportNativeContext(await c.context(ctx, { at: lease.baseEntry }), {
      conversationId: c.id,
      ...lease,
    });
  }
  private async finish(ctx: Context) {
    const c = this.conversation,
      { lease, pending } = await this.state(ctx);
    if (!pending || !lease) return;
    const { file } = await this.snapshot(lease, ctx);
    await publishNativeFile(
      this.directory,
      c.id,
      canonical(file) + '\n',
      pending.replaceable,
      this.checkpoint,
    );
    this.checkpoint?.('before-ack');
    await c.commit(async (tx) => {
      const s = await tx.doc(State, c.id);
      if (s.lease?.exportId !== lease.exportId) throw new Error('Stale native export acknowledgement');
      s.pending = null;
    }, ctx);
    this.checkpoint?.('after-ack');
  }
  recover(ctx: Context) {
    return this.serial(() => this.finish(ctx));
  }
  initialize(ctx: Context, requiredCutoff?: EntryId) {
    return this.serial(async () => {
      const c = this.conversation;
      if (!(await this.state(ctx)).lease) {
        const last = await c.commit((tx) => tx.latestEntryId(c.id), ctx);
        if (last === undefined) throw new Error('Cannot export empty native conversation');
        if (requiredCutoff !== undefined && last !== requiredCutoff) throw new Error('Prepared cutoff no longer current');
        const lease = { baseEntry: last, baseRevision: 0, exportId: randomUUID() };
        await this.snapshot(lease, ctx); // Reject unsupported initial views before recording intent.
        await c.commit(async (tx) => {
          const s = await tx.doc(State, c.id);
          if (s.lease || (await tx.latestEntryId(c.id)) !== last)
            throw new Error('Native export base changed at initialization');
          s.lease = lease;
          s.pending = { replaceable: [] };
        }, ctx);
      }
      await this.finish(ctx);
    });
  }
  /** Move only an unchanged export over specified trusted native entries. This never
   * imports file bytes or appends transcript edits; publication is still restartable. */
  advance(ctx: Context, cutoff: EntryId, allowed: (base: EntryId, rows: readonly EntryRecord[]) => boolean, meter?: EntryId) {
    return this.advanceChecked(ctx, cutoff, allowed, meter);
  }
  /** Pi can emit two system entries when the section order changes, or one
   * post-head baseline that omits retained old system rows. Permit only the
   * native generation's own system setup, never arbitrary edit targets. */
  async advancePrepared(ctx: Context, cutoff: EntryId, base: EntryId, input: EntryId | undefined, taskId: TaskId) {
    const before = await this.conversation.context(ctx, { at: base });
    const oldSystem = before.head ? before.entries.filter(r => r.kind === 'pi.system' && r.id < before.head!.id).map(r => r.id) : [];
    const baseline = (r: EntryRecord) => oldSystem.length > 0 && r.kind === 'pi.system' && r.byTaskId === taskId &&
      r.edits?.length === oldSystem.length && r.edits.every((e, i) => e.action === 'omit' && e.target === oldSystem[i]);
    await this.advanceChecked(ctx, cutoff, (id, rows) => {
      if (id !== base) return false;
      if (input !== undefined && (rows[0]?.id !== input || rows[0].kind !== 'pi.user')) return false;
      const setup = rows.slice(input === undefined ? 0 : 1);
      return setup.length <= 2 && setup.every(r => r.kind === 'pi.system' && r.byTaskId === taskId &&
        r.model?.length === 1 && r.model[0]?.role === 'system' && (!r.edits || (setup.length === 1 && baseline(r))));
    }, undefined, false, baseline);
  }
  // Head changes are allowed only via this separate path: exactly one native
  // reset/manual compaction entry, never a mixed suffix or arbitrary edit.
  async refreshAfterHead(ctx: Context) {
    await this.recover(ctx);
    const c = this.conversation;
    const latest = await c.commit(tx => tx.latestEntryId(c.id), ctx);
    if (latest === undefined) return;
    const { lease } = await this.state(ctx);
    if (!lease) return this.initialize(ctx, latest);
    if (lease.baseEntry !== latest) await this.advanceChecked(ctx, latest, (_base, rows) => {
      const r = rows[0];
      return rows.length === 1 && !!r && (
        (r.kind === 'pi.reset' && r.head === r.id) ||
        (r.kind === 'pi.compaction' && r.head !== undefined && r.head < r.id &&
          !!r.data && typeof r.data === 'object' && !Array.isArray(r.data) && r.data.reason === 'manual')
      );
    }, undefined, true);
  }
  private advanceChecked(ctx: Context, cutoff: EntryId, allowed: (base: EntryId, rows: readonly EntryRecord[]) => boolean, meter?: EntryId, allowHead = false, allowEdits?: (row: EntryRecord) => boolean) {
    return this.serial(async () => {
      await this.finish(ctx);
      const c = this.conversation, { lease } = await this.state(ctx);
      if (!lease) throw new Error('No export to advance');
      if (lease.baseEntry === cutoff) return;
      const next = { baseEntry: cutoff, baseRevision: lease.baseRevision + 1, exportId: randomUUID() };
      await this.snapshot(next, ctx); // Do not bind an unrenderable target.
      const expected = byteHash(canonical((await this.snapshot(lease, ctx)).file) + '\n');
      if (byteHash(await candidateBytes(this.path)) !== expected)
        throw new Error('Cannot refresh a changed branch file outside the import boundary');
      await c.commit(async tx => {
        const state = await tx.doc(State, c.id);
        if (canonical(state.lease) !== canonical(lease) || state.pending || (await tx.latestEntryId(c.id)) !== cutoff)
          throw new Error('Native head changed before export refresh');
        // Base plus at most three newer rows: input and two system patches.
        const page = await tx.scanEntries({ conversationId: c.id, minEntryId: lease.baseEntry, order: 'ascending' }, 4);
        const rows = page.items.slice(1);
        if (page.next !== undefined || page.items[0]?.id !== lease.baseEntry || rows.at(-1)?.id !== cutoff ||
            rows.some(r => r.conversationId !== c.id || (!allowHead && r.head !== undefined) ||
              (r.edits !== undefined && !allowEdits?.(r) && !(r.id === meter && r.kind === 'pi-freehand.native-meter'))) ||
            !allowed(lease.baseEntry, rows)) throw new Error('Unexpected history before branch refresh');
        state.lease = next; state.pending = { replaceable: [expected] };
      }, ctx);
      await this.finish(ctx);
    });
  }
  /** One compensating edit, receipt and export intent commit together. The recovery
   * coordinator independently verifies the terminal failure, originals and budget in append.
   * Never overwrite a file the agent edited after the rejected dispatch. */
  compensate(ctx: Context, cutoff: EntryId, failedHead: EntryId, append: (tx: Tx) => Promise<EntryId>) {
    return this.serial(async () => {
      await this.finish(ctx);
      const c = this.conversation, { lease } = await this.state(ctx);
      if (!lease || lease.baseEntry !== cutoff) throw new Error('Recovery export does not match rejected cutoff');
      await this.requireExport(ctx, cutoff);
      const digest = byteHash(canonical((await this.snapshot(lease, ctx)).file) + '\n');
      await c.commit(async tx => {
        const s = await tx.doc(State, c.id);
        if (s.pending || canonical(s.lease) !== canonical(lease) || await tx.latestEntryId(c.id) !== failedHead)
          throw new Error('Recovery base changed');
        const id = await append(tx);
        s.lease = { baseEntry: id, baseRevision: lease.baseRevision + 1, exportId: randomUUID() };
        s.pending = { replaceable: [digest] };
      }, ctx);
      await this.finish(ctx);
    });
  }
  /** At native idle admission the caller, holding the session lock, may consume an
   * edit at the current published head. Never overwrite changed bytes as a refresh. */
  async reconcileIdle(ctx: Context, key: string) {
    await this.recover(ctx);
    const { lease } = await this.state(ctx);
    if (!lease) return;
    const latest = await this.conversation.commit(tx => tx.latestEntryId(this.conversation.id), ctx);
    if (lease.baseEntry !== latest) {
      // A previous process may have committed a native reset/summary just
      // before refreshing the file. Never import old bytes at the new head.
      await this.refreshAfterHead(ctx);
      return;
    }
    const bytes = await candidateBytes(this.path);
    if (byteHash(bytes) !== byteHash(canonical((await this.snapshot(lease, ctx)).file) + '\n')) {
      await this.apply(ctx, { operationId: key, suffix: [] });
      const bound = (await this.state(ctx)).lease!;
      await this.requireExport(ctx, bound.baseEntry); // A replay must not discard a second edit.
    }
  }
  /** Without this check a previous run's stale file might be offered to a tool on a new request. */
  async requireExport(ctx: Context, cutoff: EntryId) {
    const s = await this.state(ctx);
    if (s.pending || s.lease?.baseEntry !== cutoff) throw new Error('No published export at prepared cutoff');
    const expected = await this.snapshot(s.lease, ctx);
    if (byteHash(await candidateBytes(this.path)) !== byteHash(canonical(expected.file) + '\n'))
      throw new Error('Branch export changed outside an eligible edit boundary');
  }
  apply(ctx: Context, boundary: NativeBoundary, invalid: 'throw' | 'archive-and-keep' = 'throw'): Promise<EntryId> {
    const { operationId } = boundary,
      suffix = [...boundary.suffix];
    return this.serial(async () => {
      if (!operationId || operationId.length > 256) throw new Error('Invalid native operation ID');
      const c = this.conversation;
      await this.finish(ctx);
      // IDs represent host-issued logical operations, not an instruction to re-read new input.
      const prior = await c.commit(
        async (tx) => jsonCopy(await tx.doc(Operation, c.id, operationId, null)),
        ctx,
      );
      if (prior.entry !== null) {
        if (canonical(prior.suffix) !== canonical(suffix))
          throw new Error('Native operation ID reused at a different boundary');
        return prior.entry;
      }
      const { lease } = await this.state(ctx);
      if (!lease) throw new Error('Initialize native branch export first');
      const bytes = await candidateBytes(this.path),
        digest = byteHash(bytes);
      const trusted = await this.snapshot(lease, ctx);
      let edits: ContextEdit[], rejection: string | undefined;
      // Limit fallback to parsing/compiling the candidate, never a failed trusted read,
      // publication, freshness check, or storage operation. No invalid bytes become edits.
      try {
        let candidate: unknown;
        try { candidate = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
        catch (err) {
          if (err instanceof SyntaxError || (err instanceof TypeError && 'code' in err && err.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'))
            throw new EditValidationError('Expected valid UTF-8 JSON');
          throw err;
        }
        const models = this.models;
        edits = models ? await trusted.compileWithImages(candidate, async () => {
          const ref = (await c.agent(ctx)).model;
          const model = ref && models.getModel(ref.provider, ref.modelId);
          if (!model) throw new Error('Native branch model unavailable for image normalization');
          return model;
        }) : trusted.compile(candidate);
      }
      catch (error) {
        if (invalid !== 'archive-and-keep' || !(error instanceof EditValidationError)) throw error;
        await archiveRejectedFile(this.path, bytes);
        rejection = error.message.slice(0, 256);
        edits = [];
      }
      const exportId = randomUUID();
      await this.checkpoint?.('before-commit');
      const id = await c.commit(async (tx) => {
        const s = await tx.doc(State, c.id),
          op = await tx.doc(Operation, c.id, operationId, null);
        if (op.entry !== null || s.pending || canonical(s.lease) !== canonical(lease))
          throw new Error('Stale native edit base or receipt');
        const latest = await tx.latestEntryId(c.id);
        if (latest !== (suffix.at(-1) ?? lease.baseEntry))
          throw new Error('Unexpected native edit suffix or stale head');
        // Scan visible history in THIS transaction. Equality of the tail ID alone does not
        // prove that no intervening edit/reset occurred. The base itself is immutable.
        const page = await tx.scanEntries(
          { conversationId: c.id, minEntryId: lease.baseEntry, order: 'ascending' },
          suffix.length + 2,
        );
        if (page.items[0]?.id !== lease.baseEntry) throw new Error('Native base no longer visible');
        checkSuffix(page.items.slice(1), suffix, c.id);
        const entry = await tx.appendEntry(c.id, {
          kind: 'pi-freehand.native-edit',
          ...(edits.length ? { edits } : {}),
          data: {
            operationId,
            baseEntry: lease.baseEntry,
            baseRevision: lease.baseRevision,
            importHash: digest,
            suffix,
            outcome: rejection === undefined ? (edits.length ? 'accepted' : 'unchanged') : 'invalid-kept',
            ...(rejection === undefined ? {} : { diagnostic: rejection }),
          },
        });
        op.entry = entry.id;
        op.suffix = suffix;
        s.lease = { baseEntry: entry.id, baseRevision: lease.baseRevision + 1, exportId };
        s.pending = { replaceable: [digest] };
        return entry.id;
      }, ctx);
      this.checkpoint?.('after-commit');
      await this.finish(ctx);
      return id;
    });
  }
}
