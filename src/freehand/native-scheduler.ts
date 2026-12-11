/** Experimental integration: explicitly installed only by the native scheduler tests. */
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import {
  defineDocFamily,
  defineExtension,
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  LiveDoc,
  ProviderDoc,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type GenerationCheckpoint,
  type Harness,
  type HookApi,
  type TaskId,
} from '@earendil-works/pi-durable';
import { NativeAdmissionHead } from './native-admission.js';
import { NativeEditWriter, type WriterCheckpoint } from './native-edit-writer.js';
import type { RequestGuard } from './request-guard.js';
import { jsonCopy } from './json.js';

type Round = { conversationId: ConversationId; assistant: EntryId; results: EntryId[] };
type Fault = 'missing' | 'failed';
type Stamp = { branch: ConversationId; receipt: EntryId };
type Options = {
  sessionDir: string;
  harness: () => Harness;
  guard: RequestGuard;
  faults?: {
    receiptFault?: (round: Readonly<Round>) => Fault | undefined;
    corruptStamp?: (stamp: Readonly<Stamp>) => Stamp;
    writerCheckpoint?: (event: { conversationId: ConversationId; point: WriterCheckpoint }) => void;
  };
  onApproved?: (info: {
    conversationId: ConversationId;
    taskId: TaskId;
    cutoff: EntryId;
    messages: Message[];
  }) => void;
};

// Fresh on fork. An edit receipt alone does not prove publication succeeded. This seal is
// written in the scheduler transaction that completes the boundary *after* publication/ack.
const Completed = defineDocFamily<{ branch: ConversationId | null; receipt: EntryId | null }, null>({
  kind: 'pi-freehand.native-boundary-done',
  scope: 'conversation',
  version: 1,
  family: true,
  history: 'latest',
  fork: 'initial',
  initial: () => ({ branch: null, receipt: null }),
  checkpointWhen: () => true,
});
const operation = (branch: ConversationId, generation: TaskId, assistant: EntryId) =>
  `round:${branch}:${generation}:${assistant}`;
function deny(msg: string): never {
  throw new Error(`Native boundary: ${msg}`);
}

/** Do not ask the successful hooks how many hooks should have succeeded. Enumerate actual
 * tool rounds from the current native run's immutable prefix and compare Pi's own turn count.
 * Effective model messages may have omitted a previous round; never count those instead. */
async function verifyRounds(
  api: HookApi,
  ctx: Context,
  first: EntryId | undefined,
  cutoff: EntryId,
  turns: number,
) {
  if (first === undefined) {
    if (turns !== 0) deny('missing run start');
    return;
  }
  const query = { minEntryId: first, maxEntryId: cutoff, order: 'ascending' as const };
  let cursor: Cursor | undefined,
    count = 0;
  let round: { assistant: EntryRecord; pending: Map<string, string>; suffix: EntryId[] } | undefined;
  do {
    const page = await api.entries(query, 128, cursor, ctx);
    for (const e of page.items) {
      if (e.conversationId !== api.conversationId) deny('inherited entry inside active run');
      const msg = e.model?.[0];
      if (!round) {
        if (e.kind === 'pi.tool-result' || e.kind === 'pi-freehand.native-edit')
          deny('orphan boundary entry');
        if (e.kind !== 'pi.assistant' || msg?.role !== 'assistant') continue;
        const calls = msg.content.filter((x) => x.type === 'toolCall');
        if (!calls.length) continue;
        const pending = new Map(calls.map((x) => [x.id, x.name]));
        if (pending.size !== calls.length || !e.byTaskId) deny('invalid native round');
        round = { assistant: e, pending, suffix: [e.id] };
      } else if (round.pending.size) {
        if (
          e.kind !== 'pi.tool-result' ||
          msg?.role !== 'toolResult' ||
          round.pending.get(msg.toolCallId) !== msg.toolName
        )
          deny('missing or mismatched tool result');
        round.pending.delete(msg.toolCallId);
        round.suffix.push(e.id);
      } else {
        const key = operation(api.conversationId, round.assistant.byTaskId!, round.assistant.id);
        const data = e.data;
        if (
          e.kind !== 'pi-freehand.native-edit' ||
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          data.operationId !== key ||
          !isDeepStrictEqual(data.suffix, round.suffix) ||
          !['accepted', 'unchanged', 'invalid-kept'].some((x) => x === data.outcome)
        )
          deny('invalid writer receipt');
        const seal = await api.snapshot(Completed, api.conversationId, key, ctx);
        if (!seal || seal.branch !== api.conversationId || seal.receipt !== e.id)
          deny('missing or mismatched completed boundary');
        count++;
        round = undefined;
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  if (round || count !== turns) deny('missing required boundary');
}

/** Caller supplies the same *required*, one-use guard wrapping the real Harness model adapter.
 * No production profile registers this extension. Lock + quiescent-editor contract as for writer. */
export function createNativeScheduler(options: Options) {
  const writers = new Map<ConversationId, NativeEditWriter>();
  async function writerFor(id: ConversationId, ctx: Context) {
    const c = await options.harness().conversation(id, ctx);
    if (!c) return deny('unknown conversation');
    let w = writers.get(id);
    if (!w) {
      w = new NativeEditWriter(options.sessionDir, c, (point) =>
        options.faults?.writerCheckpoint?.({ conversationId: id, point }),
      );
      writers.set(id, w);
    }
    return { c, w };
  }
  type Input = Round & { generation: TaskId; fault?: Fault };
  const Boundary = defineTask<Input, { phase: 'apply' }, null>({
    name: 'pi-freehand.native-round',
    version: 1,
    initial: () => ({ phase: 'apply' }),
    phases: {
      apply: async (task, rt, ctx) => {
        const { conversationId, assistant, generation, results, fault } = task.input;
        if (rt.conversationId !== conversationId || task.owner !== generation)
          deny('boundary task identity');
        const key = operation(conversationId, generation, assistant);
        const { w } = await writerFor(conversationId, ctx);
        // Pi supplies results in call order. The writer verifies their actual complete physical
        // entry order (including names/IDs) in the transaction. Preserve both semantics.
        const receipt = await w.apply(
          ctx,
          { operationId: key, suffix: [assistant, ...[...results].sort((a, b) => a - b)] },
          'archive-and-keep',
        );
        await rt.commit(async (tx) => {
          if (fault === 'failed')
            return {
              status: 'terminal',
              outcome: { status: 'failed', error: { message: 'Injected publication boundary failure' } },
            };
          const seal = await tx.doc(Completed, conversationId, key, null);
          const stamp = { branch: conversationId, receipt };
          const saved = options.faults?.corruptStamp?.(stamp) ?? stamp;
          seal.branch = saved.branch;
          seal.receipt = saved.receipt;
          return { status: 'terminal', outcome: { status: 'completed', result: null } };
        }, ctx);
      },
    },
    abort: (_t, rt, ctx) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
  return defineExtension({
    name: 'pi-freehand.native-scheduler-test',
    tasks: [Boundary],
    hooks: [
      hook(GenerationTask, {
        afterTools: (assistant, results, api) => {
          const round = { conversationId: api.conversationId, assistant, results: [...results] };
          const fault = options.faults?.receiptFault?.(round);
          if (fault === 'missing') return;
          return {
            tasks: [hookTask(Boundary, { ...round, generation: api.taskId, ...(fault ? { fault } : {}) })],
          };
        },
        beforeRequest: async ({ messages }, api, ctx) => {
          const { conversationId, taskId } = api;
          const task = await options.harness().getTask(taskId, ctx);
          if (
            task?.kind !== GenerationTask.definition.name ||
            task.conversationId !== conversationId ||
            task.state.status !== 'running'
          )
            return deny('not running generation');
          const cp = task.state.checkpoint as GenerationCheckpoint;
          const run = (await api.snapshot(LiveDoc, conversationId, ctx))?.run;
          if (cp.phase !== 'request' || run?.taskId !== taskId) return deny('not prepared active run');
          const { c, w } = await writerFor(conversationId, ctx);
          const native = await c.context(ctx, { at: cp.cutoff });
          if (!isDeepStrictEqual(native.messages, messages))
            return deny('context replaced before approval');
          const admission = await api.snapshot(NativeAdmissionHead, conversationId, ctx);
          if (admission?.id && (admission.finished || run.inputs.length !== 1 || run.inputs[0] !== admission.id))
            return deny('run differs from native admission');
          // A native continue may reuse a failed run's historical first entry. Only
          // the new admission's rounds can own receipts for *this* submission.
          const first = admission?.id && admission.base !== null
            ? (admission.base + 1) as EntryId : run.first;
          await verifyRounds(api, ctx, first !== undefined && first > cp.cutoff ? undefined : first, cp.cutoff, run.turns);
          // Never import file edits inside beforeRequest. Initial export pins the cutoff; the
          // writer must have published exactly the right view on subsequent preparations.
          await w.initialize(ctx, cp.cutoff);
          if (admission?.id && run.turns === 0 && admission.base !== null) {
            const sub = await options.harness().submission(admission.id, ctx);
            const status = await sub?.status(ctx);
            if (!status || status.conversationId !== conversationId || status.status !== 'placed') return deny('input not placed');
            await w.advance(ctx, cp.cutoff, (base, rows) => {
              if (base !== admission.base) return false;
              const input = status.type === 'input';
              if (input && (rows[0]?.id !== status.entry || rows[0].kind !== 'pi.user')) return false;
              const setup = rows.slice(input ? 1 : 0);
              return setup.length <= 1 && setup.every(e => e.kind === 'pi.system' && e.byTaskId === taskId);
            });
          }
          await w.requireExport(ctx, cp.cutoff);
          const identity = await api.snapshot(ProviderDoc, conversationId, ctx);
          if (!identity?.sessionId) return deny('missing provider identity');
          options.onApproved?.({
            conversationId,
            taskId,
            cutoff: cp.cutoff,
            messages: jsonCopy([...native.messages]),
          });
          return {
            messages: options.guard.approve(native.messages, {
              ...cp.model,
              sessionId: identity.sessionId,
            }),
          };
        },
      }),
    ],
  });
}
