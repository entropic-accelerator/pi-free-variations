/** Native, branch-local compensation for one attributable provider rejection. */
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import {
  defineDoc, LiveDoc, type ContextEdit, type ContextView, type Conversation, type EntryId,
  type EntryRecord, type GenerationCheckpoint, type GenerationHooks, type Harness, type SubmissionId, type TaskId,
} from '@earendil-works/pi-durable';
import { rejectsEditedHistory } from './recovery.js';
import { NativeAdmissionHead } from './native-admission.js';
import { NativeEditWriter } from './native-edit-writer.js';
import { fingerprint } from './json.js';

type Rejection = { submission: SubmissionId; generation: TaskId; cutoff: EntryId; edit: EntryId; errorHash: string };
type Spent = { failed: SubmissionId; compensation: EntryId; continuation: SubmissionId | null };
export const NativeRecovery = defineDoc<{ proof: Rejection | null; spent: Spent | null }>({
  kind: 'pi-freehand.native-recovery', scope: 'conversation', version: 1, history: 'latest', fork: 'initial',
  initial: () => ({ proof: null, spent: null }), checkpointWhen: () => true,
});
const record = (x: unknown): x is Record<string,unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
type Part = { type: 'text' | 'image'; hash: string };
function userParts(m: Message): Part[] | undefined {
  if (m.role !== 'user') return;
  return typeof m.content === 'string' ? [{ type: 'text', hash: fingerprint(m.content) }] : m.content.map(p =>
    p.type === 'text' ? { type: 'text', hash: fingerprint(p.text) } : { type: 'image', hash: fingerprint(`data:${p.mimeType};base64,${p.data}`) });
}
function sentParts(item: unknown): Part[] | undefined {
  if (!record(item) || item.role !== 'user' || !Array.isArray(item.content)) return;
  const parts: Part[] = [];
  for (const p of item.content) {
    if (record(p) && p.type === 'input_text' && typeof p.text === 'string') parts.push({type:'text',hash:fingerprint(p.text)});
    else if (record(p) && p.type === 'input_image' && typeof p.image_url === 'string') parts.push({type:'image',hash:fingerprint(p.image_url)});
    else return;
  }
  return parts;
}
/** Insist on a single located, uniquely changed item, not a generic invalid_request_error.
 * Responses input indices need not be native message indices (tools & reasoning options can add items).
 * Use the actual transport ordering; never use this content comparison to identify targets for writing. */
export function pointsToChangedUserItem(detail: string, wire: readonly (Part[] | undefined)[], edit: EntryRecord, before: ContextView, after: ContextView) {
  if (!rejectsEditedHistory(detail)) return false;
  const paths = [...detail.matchAll(/\binput(?:\[(\d+)\]|\.(\d+))\.content(?:\[(\d+)\]|\.(\d+))?/gi)];
  const locations = new Set(paths.map(m => `${m[1] ?? m[2]}:${m[3] ?? m[4] ?? ''}`));
  if (locations.size !== 1) return false;
  const path = paths[0]!, at = Number(path[1] ?? path[2]), contentIndex = path[3] ?? path[4];
  const sent = wire[at];
  if (!sent?.length) return false;
  const fp = fingerprint(sent);
  if (wire.filter(p => p && fingerprint(p) === fp).length !== 1) return false;
  const targets = new Set(edit.edits?.map(e => e.target));
  const matching = after.contributions.flatMap((msgs,i) => msgs.flatMap(m => {
    const parts = userParts(m);
    return parts && fingerprint(parts) === fp ? [after.entries[i]!.id] : [];
  }));
  if (matching.length !== 1 || !targets.has(matching[0]!)) return false;
  const prior = before.messages.flatMap(m => userParts(m) ?? []);
  const cited = contentIndex !== undefined ? sent[Number(contentIndex)] : sent.length === 1 ? sent[0] : undefined;
  // A reference to the entire multi-part content is insufficient to identify a faulty part.
  if (!cited || (/image/i.test(detail) && cited.type !== 'image')) return false;
  return !prior.some(p => p.type === cited.type && p.hash === cited.hash);
}
function editedBoundary(view: ContextView, branch: number) {
  // Only the just-edited request qualifies. A round meter can follow the edit without
  // changing its targets. Never roll an inherited, already-used or superseded edit back.
  let i = view.entries.length - 1;
  if (view.entries[i]?.kind === 'pi-freehand.native-meter' && !view.entries[i]?.edits && view.entries[i]?.conversationId === branch) i--;
  const e = view.entries[i];
  return e?.kind === 'pi-freehand.native-edit' && e.conversationId === branch && e.edits?.length &&
    record(e.data) && e.data.outcome === 'accepted' && typeof e.data.operationId === 'string' && e.data.operationId.startsWith('round:') &&
    typeof e.data.baseEntry === 'number' ? {e, base:e.data.baseEntry as EntryId} : undefined;
}

export function createNativeRecoveryHooks(harness: () => Harness): Pick<GenerationHooks, 'beforeProviderRequest'|'afterResponse'> {
  // Fingerprints only, erased when this request ends. No failure is recoverable just because
  // a beforeRequest hook ran: the guarded provider must have prepared a matching payload.
  const sent = new Map<TaskId,{cutoff: EntryId; parts:(Part[] | undefined)[]}>();
  return {
    beforeProviderRequest: async ({model,payload}, api, ctx) => {
      sent.delete(api.taskId);
      if (model.api !== 'openai-responses' || !record(payload) || !Array.isArray(payload.input)) return;
      const t = await harness().getTask(api.taskId, ctx);
      if (t?.conversationId !== api.conversationId || t.state.status !== 'running') return;
      const cp = t.state.checkpoint as GenerationCheckpoint;
      if (cp.phase === 'request') sent.set(api.taskId, {cutoff:cp.cutoff, parts:payload.input.map(sentParts)});
    },
    afterResponse: async (m, api, ctx) => {
      const wire = sent.get(api.taskId); sent.delete(api.taskId);
      if (!wire || m.stopReason !== 'error' || !m.errorMessage || !rejectsEditedHistory(m.errorMessage)) return;
      const h = harness(), c = await h.conversation(api.conversationId,ctx);
      if (!c || (await h.snapshot(NativeRecovery,c.id,ctx))?.spent) return;
      const view = await c.context(ctx,{at:wire.cutoff}), rb = editedBoundary(view,c.id);
      if (!rb) return;
      const old = await c.context(ctx,{at:rb.base});
      if (!pointsToChangedUserItem(m.errorMessage,wire.parts,rb.e,old,view)) return;
      const errorHash = fingerprint(m.errorMessage);
      await c.commit(async tx => {
        const doc = await tx.doc(NativeRecovery,c.id), live = await tx.doc(LiveDoc,c.id), head = await tx.doc(NativeAdmissionHead,c.id);
        if (doc.spent || !live.run || live.run.taskId !== api.taskId || live.run.inputs.length !== 1 || live.run.inputs[0] !== head.id || !head.id || head.finished ||
          await tx.latestEntryId(c.id) !== wire.cutoff) return;
        doc.proof = {submission:head.id,generation:api.taskId,cutoff:wire.cutoff,edit:rb.e.id,errorHash};
      },ctx);
    },
  };
}

/** Called with the session writer lock, *after* this failed submission settled. */
export async function recoverNativeFailure(h: Harness, c: Conversation, w: NativeEditWriter, failed: SubmissionId, detail: unknown, ctx: Context) {
  const state = await h.snapshot(NativeRecovery,c.id,ctx);
  if (state?.spent?.failed === failed && state.spent.continuation !== null) return state.spent.continuation;
  if (state?.spent && state.spent.failed !== failed) return;
  const p = state?.proof;
  if (!p || p.submission !== failed || typeof detail !== 'string' || p.errorHash !== fingerprint(detail) || !rejectsEditedHistory(detail)) return;
  const live = await h.snapshot(LiveDoc,c.id,ctx), failure = live?.runFailure;
  if (live?.run || !failure || failure.reason !== 'model_error' || failure.detail !== detail || failure.taskId !== p.generation || failure.inputs.length !== 1 || failure.inputs[0] !== failed) return;
  if (!state?.spent) {
    const view = await c.context(ctx,{at:p.cutoff}), rb = editedBoundary(view,c.id);
    if (!rb || rb.e.id !== p.edit) return;
    const page = await c.entries({minEntryId:p.cutoff,order:'ascending'},3,undefined,ctx);
    const err = page.items[1], m = err?.model?.[0];
    if (page.next || page.items.length !== 2 || page.items[0]?.id !== p.cutoff || err?.kind !== 'pi.assistant' || err.byTaskId !== p.generation ||
      err.conversationId !== c.id || err.edits || err.head || m?.role !== 'assistant' || m.stopReason !== 'error' || m.errorMessage !== detail) return;
    const old = await c.context(ctx,{at:rb.base});
    const edits: ContextEdit[] = [];
    for (const {target} of rb.e.edits!) {
      const i = old.entries.findIndex(e => e.id === target);
      if (i < 0) return;
      const messages = old.contributions[i]!;
      edits.push(messages.length ? {target,action:'replace',messages} : {target,action:'omit'});
    }
    await w.compensate(ctx,p.cutoff,err.id,async tx => {
      const budget = await tx.doc(NativeRecovery,c.id), head = await tx.doc(NativeAdmissionHead,c.id), current = await tx.doc(LiveDoc,c.id);
      if (budget.spent || budget.proof?.edit !== p.edit || head.id !== failed || head.finished || current.run || current.runFailure?.taskId !== p.generation)
        throw new Error('Native rejection no longer attributable');
      const entry = await tx.appendEntry(c.id,{kind:'pi-freehand.native-recovery',edits,data:{failed,rejected:p.edit,cutoff:p.cutoff,errorEntry:err.id}});
      budget.spent = {failed,compensation:entry.id,continuation:null};
      return entry.id;
    });
  }
  // Crash after compensation or during publication: finish the exact pending export
  // before admitting a continuation. Crash after admission: return its saved ID.
  await w.recover(ctx);
  const saved = (await h.snapshot(NativeRecovery,c.id,ctx))?.spent;
  if (!saved || saved.failed !== failed) return;
  await w.requireExport(ctx,saved.compensation);
  return c.commit(async tx => {
    const b = await tx.doc(NativeRecovery,c.id), admission = await tx.doc(NativeAdmissionHead,c.id);
    if (b.spent?.failed !== failed) throw new Error('Missing native recovery intent');
    if (b.spent.continuation !== null) return b.spent.continuation;
    if (admission.id !== failed || admission.finished || await tx.latestEntryId(c.id) !== b.spent.compensation) throw new Error('Stale native recovery intent');
    const id = await c.admit(tx,{type:'continue'});
    b.spent.continuation = id;
    admission.id = id; admission.base = b.spent.compensation; admission.finished = false;
    return id;
  },ctx);
}
