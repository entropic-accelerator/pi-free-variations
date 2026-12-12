/** Admissions on one exclusively locked native-format session. No legacy or root fallback. */
import { recordNativeMeter } from './native-meter.js';
import type { Models } from '@earendil-works/pi-ai/models';
import type { Context } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily, LiveDoc, type Conversation, type ConversationCreateOptions, type ConversationId,
  type EntryId, type Harness, type SubmissionId } from '@earendil-works/pi-durable';
import { NativeEditWriter } from './native-edit-writer.js';
import { verifyRounds } from './native-boundary-receipts.js';
import { recoverNativeFailure } from './native-recovery.js';
import { fingerprint } from './json.js';

type Action = { kind: 'input'; text: string } | { kind: 'continue' };
// Both records start empty on a fork; inherited transcript is not an inherited submission.
export const NativeAdmissionHead = defineDoc<{ id: SubmissionId | null; base: EntryId | null; finished: boolean }>({
  kind: 'pi-freehand.native-admission-head', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ id: null, base: null, finished: true }), checkpointWhen: () => true,
});
const Requests = defineDocFamily<{ id: SubmissionId | null; hash: string }, null>({
  kind: 'pi-freehand.native-request', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', family: true,
  initial: () => ({ id: null, hash: '' }), checkpointWhen: () => true,
});
function validateKey(key: string) {
  if (!key.trim() || key.length > 256) throw new Error('Expected a nonempty request ID of at most 256 characters');
}
export class NativeAdmission {
  constructor(private readonly h: Harness, private readonly sessionDir: string, private readonly models?: Pick<Models, 'getModel'>) {}
  private async conversation(ctx: Context, id: number) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Expected a positive native conversation ID');
    const c = await this.h.conversation(id as ConversationId, ctx);
    if (!c) throw new Error(`Unknown native conversation ${id}`);
    return c;
  }
  async fork(ctx: Context, cid: number, at: number, options: ConversationCreateOptions = {ownership: {kind: 'ownerless'}}) {
    const c = await this.conversation(ctx, cid);
    if (!Number.isSafeInteger(at) || at < 1) throw new Error('Expected a positive native entry ID');
    // Native visibility and as-of owner selection are authoritative. Do not copy an
    // active parent file or initialize the scheduler: child export is lazy on first request.
    return (await c.fork(at as EntryId, options, ctx)).id;
  }
  private async wait(ctx: Context, c: Conversation, id: SubmissionId) {
    let sub = await this.h.submission(id, ctx);
    if (!sub || (await sub.status(ctx)).conversationId !== c.id) throw new Error('Invalid branch submission pointer');
    let result = await sub.wait(ctx);
    if (this.models && result.type !== 'write' && result.status === 'unanswered' && result.reason === 'model_error') {
      const resumed = await recoverNativeFailure(this.h, c, new NativeEditWriter(this.sessionDir, c, undefined, this.models), id, result.detail, ctx);
      if (resumed !== undefined) {
        id = resumed;
        sub = await this.h.submission(id, ctx);
        if (!sub || (await sub.status(ctx)).conversationId !== c.id) throw new Error('Invalid recovery continuation');
        result = await sub.wait(ctx);
      }
    }
    const head = await this.h.snapshot(NativeAdmissionHead, c.id, ctx);
    if (head?.id === id && !head.finished) {
      await c.waitForIdle(ctx);
      if (result.type !== 'write' && result.status === 'done') {
        const answer = result.answer;
        const writer = new NativeEditWriter(this.sessionDir, c, undefined, this.models);
        if (this.models) await recordNativeMeter(ctx, c, writer, this.models, answer, answer, 'final');
        else await writer.advance(ctx, answer, (_base, rows) =>
          rows.length === 1 && rows[0]?.id === answer && rows[0]?.kind === 'pi.assistant');
      }
      await c.commit(async tx => {
        const s = await tx.doc(NativeAdmissionHead, c.id);
        if (s.id === id) s.finished = true;
      }, ctx);
    }
    return { ...result, submissionId: result.id };
  }
  private async verifyPrevious(ctx: Context, c: Conversation) {
    const head = await this.h.snapshot(NativeAdmissionHead, c.id, ctx);
    // A new admission must not turn a failed tool boundary into an approved
    // one by starting a new run with a new first entry and zero turns. On an
    // explicitly forked branch the parent run is not a child submission.
    const failed = (await this.h.snapshot(LiveDoc, c.id, ctx))?.runFailure;
    if (head?.id && failed?.inputs.includes(head.id)) {
      const first = head.base !== null ? (head.base + 1) as EntryId : failed.first;
      const cutoff = await c.commit(tx => tx.latestEntryId(c.id), ctx);
      if (first !== undefined && cutoff !== undefined && first <= cutoff) {
        await verifyRounds({ conversationId: c.id, entries: c.entries.bind(c), snapshot: this.h.snapshot.bind(this.h) },
          ctx, first, cutoff, undefined);
      }
    }
  }
  /** User-initiated changes run at an idle branch boundary under the session
   * writer lock. Do not turn a missing round receipt into an approved summary.
   * Resolve an unfinished submission explicitly with resume, never here. */
  async beforeControl(ctx: Context, cid: number, operationId: string) {
    const c = await this.conversation(ctx, cid);
    const live = await this.h.snapshot(LiveDoc, c.id, ctx);
    const head = await this.h.snapshot(NativeAdmissionHead, c.id, ctx);
    if (live?.run || live?.compactions?.length || (head?.id && !head.finished))
      throw new Error('Conversation is busy; resume existing work before changing history');
    await this.verifyPrevious(ctx, c);
    const writer = new NativeEditWriter(this.sessionDir, c, undefined, this.models);
    await writer.reconcileIdle(ctx, operationId);
    return { c, writer };
  }
  async submit(ctx: Context, cid: number, key: string, action: Action) {
    validateKey(key);
    if (action.kind === 'input' && !action.text.trim()) throw new Error('Expected nonempty input');
    const c = await this.conversation(ctx, cid), hash = fingerprint(action), member = fingerprint(key);
    const old = await this.h.snapshot(Requests, c.id, member, ctx);
    if (old?.id) {
      if (old.hash !== hash) throw new Error('Request ID already used for different input or action');
      return this.wait(ctx, c, old.id);
    }
    const head = await this.h.snapshot(NativeAdmissionHead, c.id, ctx);
    if (head?.id && !head.finished) {
      if ((await this.h.snapshot(LiveDoc, c.id, ctx))?.run) throw new Error('Conversation is busy; resume the existing request');
      await this.wait(ctx, c, head.id);
    }
    await this.verifyPrevious(ctx, c);
    const w = new NativeEditWriter(this.sessionDir, c, undefined, this.models);
    // Idempotent pre-admission commit. Pi forbids admit after appendEntry in one tx.
    await w.reconcileIdle(ctx, `idle:${member}:${hash}`);
    const id = await c.commit(async tx => {
      const req = await tx.doc(Requests, c.id, member, null), latest = await tx.doc(NativeAdmissionHead, c.id);
      if (req.id || !latest.finished) throw new Error('Concurrent native admission');
      latest.base = (await tx.latestEntryId(c.id)) ?? null;
      const id = await c.admit(tx, action.kind === 'input'
        ? { type: 'input', content: action.text, whenBusy: 'reject', requestId: key }
        : { type: 'continue', requestId: key });
      req.hash = hash; req.id = id; latest.id = id; latest.finished = false;
      return id;
    }, ctx);
    return this.wait(ctx, c, id);
  }
  async resume(ctx: Context, cid: number, key: string) {
    validateKey(key);
    const c = await this.conversation(ctx, cid), req = await this.h.snapshot(Requests, c.id, fingerprint(key), ctx);
    if (!req?.id) throw new Error('No such request ID on this conversation');
    return this.wait(ctx, c, req.id);
  }
}
