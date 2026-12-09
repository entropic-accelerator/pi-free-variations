import { mkdir, open, readFile, rename, rm, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import { defineDoc, defineEntry, type Conversation, type EntryId, type Harness } from '@earendil-works/pi-durable';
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
export type BridgeOptions = { fault?: (point: BridgeFaultPoint) => void | Promise<void> };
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
  sync(cutoff: EntryId | undefined, context: Context): Promise<Message[]> {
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
      const bytes = await this.read();
      const currentHash = fileHash(bytes);
      let history = state.messages;
      let imported: State['lastImport'] = null;
      if (bytes !== null && currentHash !== state.exportHash) {
        try {
          if (!state!.revision) throw new Error('unrecognized file before the first export');
          history = validateEdit(JSON.parse(bytes.toString('utf8')) as unknown, envelope(state));
          imported = { hash: currentHash!, outcome: 'accepted', diagnostic: null };
        } catch (error) {
          const reason = error instanceof SyntaxError ? 'invalid JSON' : (error as Error).message;
          await this.archive(bytes, 'rejected');
          const diagnostic = `[context] Rejected transcript edit: ${reason}. Kept the committed view; saved rejected bytes in context-rejected/.`;
          history = [...history, { role: 'user', content: diagnostic, timestamp: Date.now() }];
          imported = { hash: currentHash!, outcome: 'rejected', diagnostic };
        }
      }
      const suffix = raw.slice(state.sourceCount).filter((message): message is HistoryMessage => message.role !== 'system');
      history = [...history, ...suffix];
      validatePairs(history);
      if (!state.revision || imported || suffix.length || raw.length !== state.sourceCount) {
        const next: State = { ...state, revision: state.revision + 1, messages: jsonCopy(history),
          sourceCount: raw.length, sourceHash: fingerprint(raw), through: cutoff ?? view.entries.at(-1)?.id ?? null,
          exportId: randomUUID(), pending: null, lastImport: imported ?? state.lastImport };
        const encoded = encodeEnvelope(envelope(next));
        if (Buffer.byteLength(encoded) > 16 * 1024 * 1024) throw new Error('Projected context exceeds the 16 MiB file limit.');
        const targetHash = digest(encoded);
        next.pending = { previousHash: currentHash, targetHash };
        await root.commit(async (tx) => {
          const doc = await tx.doc(ContextDoc, root.id);
          if (doc.revision !== state!.revision) throw new Error('Concurrent context revision.');
          Object.assign(doc, next);
          await tx.appendEntry(ContextRevision, root.id, { data: { revision: next.revision, sourceCount: next.sourceCount,
            sourceHash: next.sourceHash, exportHash: targetHash, importHash: imported?.hash ?? null, outcome: imported?.outcome ?? 'append' } });
        }, context);
        await this.options.fault?.('intent');
        state = await this.recover(next, context);
      } else if (bytes === null) {
        // Reconstruct a deleted unedited export, with an intent just like any other export.
        await root.commit(async (tx) => { (await tx.doc(ContextDoc, root.id)).pending = { previousHash: null, targetHash: state!.exportHash! }; }, context);
        state = await this.recover((await this.state(context))!, context);
      }
      return [...raw.filter((message) => message.role === 'system'), ...jsonCopy(state.messages)];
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
