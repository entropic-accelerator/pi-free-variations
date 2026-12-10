import { mkdir, open, readFile, rename, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import { defineDoc, defineEntry, type Conversation, type EntryId, type Harness, type SubmissionId } from '@earendil-works/pi-durable';
import { RecoveryDoc } from './recovery.js';
import type { Meter } from './meter.js';
import { digest, fingerprint, jsonCopy } from './json.js';
import { encodeEnvelope, validateEdit, validatePairs, type ContextEnvelope, type HistoryMessage } from './context-format.js';

type State = {
  revision: number;
  messages: HistoryMessage[];
  sourceCount: number;
  sourceHash: string;
  through: EntryId | null;
  exportId: string;
  exportHash: string | null;
  pending: { previousHash: string | null; targetHash: string } | null;
  validation?: { baseMessagesJson: string; sourceCount: number; submittedAfter: number; revision: number } | null;
  lastImport: { hash: string; outcome: 'accepted' | 'rejected'; diagnostic: string | null } | null;
};
export const ContextDoc = defineDoc<Omit<State, 'messages'> & { messages: JsonValue[] }>({
  kind: 'pi-freehand.context', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ revision: 0, messages: [], sourceCount: 0, sourceHash: fingerprint([]), through: null,
    exportId: '', exportHash: null, pending: null, lastImport: null }),
  checkpointWhen: () => true,
});
export const ContextRevision = defineEntry<{ revision: number; sourceCount: number; sourceHash: string;
  exportHash: string; importHash: string | null; outcome: string }>('pi-freehand.context-revision');
export type BridgeFaultPoint = 'intent' | 'renamed' | 'acked';
export type BridgeOptions = { fault?: (point: BridgeFaultPoint) => void | Promise<void>;
  meter?: Meter; recovery?: boolean; normalizeImages?: (messages: HistoryMessage[], previous: HistoryMessage[]) => Promise<HistoryMessage[]> };
const envelope = (state: State): ContextEnvelope => ({ version: 1, baseRevision: state.revision, exportId: state.exportId, messages: state.messages });
const fileHash = (bytes: Buffer | null): string | null => bytes === null ? null : digest(bytes);

/** One root, one writer. Filesystem I/O is deliberately outside all database commit callbacks. */
export class ContextBridge {
  readonly path: string;
  private line: Promise<unknown> = Promise.resolve();
  constructor(readonly directory: string, private readonly host: () => { harness: Harness; root: Conversation }, private readonly options: BridgeOptions = {}) {
    this.path = join(directory, 'transcript.json');
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.line.then(work, work);
    this.line = next.catch(() => {});
    return next;
  }
  async state(context: Context): Promise<State | undefined> {
    const { harness, root } = this.host();
    // Only bridge writes populate this document; file input passes validateEdit first.
    return await harness.snapshot(ContextDoc, root.id, context) as unknown as State | undefined;
  }
  private async read(): Promise<Buffer | null> {
    try {
      const info = await lstat(this.path);
      if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error('Context file must be a regular file of at most 16 MiB.');
      return await readFile(this.path);
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  private async archive(bytes: Buffer, kind: string): Promise<void> {
    const directory = join(this.directory, 'context-rejected');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = await open(join(directory, `${kind}-${digest(bytes)}-${randomUUID()}.json`), 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    const dir = await open(directory, 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }
  private async replace(bytes: string, expectedHash: string | null): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
      if (fileHash(await this.read()) !== expectedHash) throw new Error('Context file changed during export; retained it. Stop concurrent writers and use context-restore if needed.');
      await rename(temporary, this.path);
      // Local POSIX filesystem contract; unsupported filesystems fail instead of claiming durability.
      const directory = await open(this.directory, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
  private async ack(state: State, context: Context): Promise<State> {
    const { root } = this.host();
    await root.commit(async (tx) => {
      const doc = await tx.doc(ContextDoc, root.id);
      if (doc.revision !== state.revision || doc.pending?.targetHash !== state.pending?.targetHash) throw new Error('Context export revision changed.');
      doc.exportHash = state.pending!.targetHash;
      doc.pending = null;
    }, context);
    await this.options.fault?.('acked');
    return (await this.state(context))!;
  }
  private async recover(state: State, context: Context): Promise<State> {
    if (!state.pending) return state;
    const bytes = await this.read();
    const current = fileHash(bytes);
    if (current === state.pending.targetHash) return this.ack(state, context);
    if (current === null || current === state.pending.previousHash) {
      await this.replace(encodeEnvelope(envelope(state)), current);
      await this.options.fault?.('renamed');
      return this.ack(state, context);
    }
    // Rename succeeded, then the model edited the *new* export before the DB ack.
    // Acknowledge the export, not the edit; normal import below validates the latter.
    try {
      const candidate: unknown = JSON.parse(bytes!.toString('utf8'));
      if (candidate && typeof candidate === 'object' && 'baseRevision' in candidate && 'exportId' in candidate &&
        candidate.baseRevision === state.revision && candidate.exportId === state.exportId) return this.ack(state, context);
    } catch { /* conflicting bytes are preserved, never overwritten */ }
    throw new Error('Unresolved context export conflict; file retained. Inspect it, then use context-restore to archive and restore the committed view.');
  }
  sync(cutoff: EntryId | undefined, context: Context, assistant?: EntryId): Promise<Message[]> {
    return this.serial(async () => {
      const { root } = this.host();
      let state = await this.state(context);
      if (!state) {
        await root.commit(async (tx) => { await tx.doc(ContextDoc, root.id); }, context);
        state = (await this.state(context))!;
      }
      state = await this.recover(state, context);
      const view = await root.context(context, cutoff === undefined ? {} : { at: cutoff });
      const raw = view.messages;
      if (raw.length < state.sourceCount || fingerprint(raw.slice(0, state.sourceCount)) !== state.sourceHash) {
        throw new Error('Immutable context prefix changed; reset, compaction and model switching are unsupported.');
      }
      // Only a leading host system message is supported; do not change positional instructions by moving them.
      if (raw.slice(1).some((m) => m.role === 'system')) throw new Error('Mid-history system changes are unsupported for editable context.');
      let validation = state.validation ?? null;
      if (validation && assistant) {
        const entry = await root.commit((tx) => tx.entry(assistant), context);
        const response = entry?.model?.find((m) => m.role === 'assistant');
        if (response && ['stop', 'length', 'toolUse'].includes(response.stopReason) &&
          raw.findLastIndex((m) => fingerprint(m) === fingerprint(response)) >= validation.submittedAfter) validation = null;
      }
      const bytes = await this.read();
      const currentHash = fileHash(bytes);
      let history = state.messages;
      let imported: State['lastImport'] = null;
      if (bytes !== null && currentHash !== state.exportHash) {
        try {
          if (!state!.revision) throw new Error('unrecognized file before the first export');
          history = validateEdit(JSON.parse(bytes.toString('utf8')) as unknown, envelope(state), !!this.options.normalizeImages);
          if (this.options.normalizeImages) history = await this.options.normalizeImages(history, state.messages);
          if (this.options.recovery) validation = {
            baseMessagesJson: validation?.baseMessagesJson ?? JSON.stringify(state.messages),
            sourceCount: validation?.sourceCount ?? state.sourceCount, submittedAfter: raw.length, revision: state.revision + 1,
          };
          imported = { hash: currentHash!, outcome: 'accepted', diagnostic: null };
        } catch (error) {
          const reason = (error instanceof SyntaxError ? 'invalid JSON' : (error as Error).message).slice(0, 400);
          await this.archive(bytes, 'rejected');
          const diagnostic = `[context] Rejected transcript edit: ${reason}. Kept the committed view; saved rejected bytes in context-rejected/.`;
          history = [...state.messages, { role: 'user', content: diagnostic, timestamp: Date.now() }];
          imported = { hash: currentHash!, outcome: 'rejected', diagnostic };
        }
      }
      const suffix = raw.slice(state.sourceCount).filter((message): message is HistoryMessage => message.role !== 'system');
      history = [...history, ...suffix];
      validatePairs(history);
      const meter = assistant && this.options.meter ? await this.options.meter.prepare(assistant, [...raw.filter((m) => m.role === 'system'), ...history], context) : undefined;
      if (meter) history.push(meter.message);
      if (!state.revision || imported || suffix.length || raw.length !== state.sourceCount || meter || fingerprint(validation) !== fingerprint(state.validation ?? null)) {
        const next: State = { ...state, revision: state.revision + 1, messages: jsonCopy(history),
          sourceCount: raw.length, sourceHash: fingerprint(raw), through: cutoff ?? view.entries.at(-1)?.id ?? null,
          exportId: randomUUID(), pending: null, ...(this.options.recovery ? { validation } : {}), lastImport: imported ?? state.lastImport };
        const encoded = encodeEnvelope(envelope(next));
        if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('Projected context exceeds the 16 MiB file limit.');
        const targetHash = digest(encoded);
        next.pending = { previousHash: currentHash, targetHash };
        await root.commit(async (tx) => {
          const doc = await tx.doc(ContextDoc, root.id);
          if (doc.revision !== state!.revision) throw new Error('Concurrent context revision.');
          Object.assign(doc, next);
          if (meter) await this.options.meter!.commit(tx, meter.record);
          await tx.appendEntry(ContextRevision, root.id, { data: { revision: next.revision, sourceCount: next.sourceCount,
            sourceHash: next.sourceHash, exportHash: targetHash, importHash: imported?.hash ?? null, outcome: imported?.outcome ?? 'append' } });
        }, context);
        await this.options.fault?.('intent');
        state = await this.recover(next, context);
        if (meter) this.options.meter!.publish(meter.record.line);
      } else if (bytes === null) {
        // Reconstruct a deleted unedited export, with an intent just like any other export.
        await root.commit(async (tx) => { (await tx.doc(ContextDoc, root.id)).pending = { previousHash: null, targetHash: state!.exportHash! }; }, context);
        state = await this.recover((await this.state(context))!, context);
      }
      return [...raw.filter((message) => message.role === 'system'), ...jsonCopy(state.messages)];
    });
  }
  /** Commit rollback intent first; admit continuation only after its export is reconciled. */
  rollback(failed: SubmissionId, context: Context): Promise<SubmissionId | undefined> {
    return this.serial(async () => {
      if (!this.options.recovery) return undefined;
      const { root, harness } = this.host();
      if ((await harness.snapshot(RecoveryDoc, root.id, context))?.failed) return undefined;
      let state = await this.state(context);
      if (!state?.validation) return undefined;
      state = await this.recover(state, context);
      const validation = state.validation!;
      const bytes = await this.read();
      if (fileHash(bytes) !== state.exportHash) throw new Error('Context changed after the rejected request; retained it instead of rolling back an unsent edit.');
      const view = await root.context(context);
      if (fingerprint(view.messages.slice(0, state.sourceCount)) !== state.sourceHash) throw new Error('Context source changed before rollback.');
      if (bytes) await this.archive(bytes, 'provider-rejected');
      const history = JSON.parse(validation.baseMessagesJson) as HistoryMessage[];
      history.push(...view.messages.slice(validation.sourceCount).filter((m): m is HistoryMessage => m.role !== 'system'));
      history.push({ role: 'user', content: '[harness] The provider rejected the edited history. Restored the last accepted working history with all newer turns; retrying once. The rejected revision was archived.', timestamp: Date.now() });
      validatePairs(history);
      const next: State = { ...state, revision: state.revision + 1, messages: history, validation: null,
        exportId: randomUUID(), sourceCount: view.messages.length, sourceHash: fingerprint(view.messages),
        through: view.entries.at(-1)?.id ?? state.through, pending: null };
      const encoded = encodeEnvelope(envelope(next));
      if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('Rollback context exceeds the 16 MiB file limit.');
      const targetHash = digest(encoded);
      next.pending = { previousHash: fileHash(bytes), targetHash };
      await root.commit(async (tx) => {
        const recovery = await tx.doc(RecoveryDoc, root.id);
        if (recovery.failed) throw new Error('Recovery already prepared.');
        const doc = await tx.doc(ContextDoc, root.id);
        if (doc.revision !== state!.revision) throw new Error('Context revision changed before rollback.');
        Object.assign(doc, next);
        await tx.appendEntry(ContextRevision, root.id, { data: { revision: next.revision, sourceCount: next.sourceCount,
          sourceHash: next.sourceHash, exportHash: targetHash, importHash: null, outcome: 'provider-rollback' } });
        recovery.failed = failed; recovery.rejectedRevision = validation.revision;
      }, context);
      await this.options.fault?.('intent');
      await this.recover(next, context);
      return this.admitRecovery(context);
    });
  }
  private async admitRecovery(context: Context): Promise<SubmissionId> {
    const { root } = this.host();
    return root.commit(async (tx) => {
      const recovery = await tx.doc(RecoveryDoc, root.id);
      if (!recovery.failed) throw new Error('Missing recovery intent.');
      if (recovery.continuation) return recovery.continuation;
      // Admission reads tables: it must precede any appendEntry/table write in this commit.
      const id = await root.admit(tx, { type: 'continue' });
      recovery.continuation = id;
      return id;
    }, context);
  }
  /** Resume an intent interrupted before continuation admission, without spending the rollback budget again. */
  resumeRecovery(context: Context): Promise<SubmissionId | undefined> {
    return this.serial(async () => {
      const { harness, root } = this.host();
      const recovery = await harness.snapshot(RecoveryDoc, root.id, context);
      if (!recovery?.failed || recovery.continuation) return recovery?.continuation ?? undefined;
      const state = await this.state(context);
      if (!state) throw new Error('Recovery has no committed context.');
      await this.recover(state, context);
      return this.admitRecovery(context);
    });
  }
  /** Explicit, offline recovery; archive current bytes before restoring the accepted database view. */
  restore(context: Context): Promise<void> {
    return this.serial(async () => {
      const state = await this.state(context);
      if (!state?.revision) throw new Error('No committed editable context to restore.');
      const bytes = await this.read();
      if (bytes) await this.archive(bytes, 'restored');
      const { root } = this.host();
      const pending = { previousHash: fileHash(bytes), targetHash: digest(encodeEnvelope(envelope(state))) };
      await root.commit(async (tx) => { (await tx.doc(ContextDoc, root.id)).pending = pending; }, context);
      await this.recover({ ...state, pending }, context);
    });
  }
}
