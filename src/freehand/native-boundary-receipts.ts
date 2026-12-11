import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@earendil-works/chord/context';
import { defineDocFamily, type ConversationId, type EntryId, type EntryRecord, type TaskId, type Cursor, type HookApi } from '@earendil-works/pi-durable';

// Fresh on fork. An edit receipt alone does not prove publication succeeded. This seal is
// written in the scheduler transaction that completes the boundary *after* publication/ack.
export const Completed = defineDocFamily<{ branch: ConversationId | null; receipt: EntryId | null }, null>({
  kind: 'pi-freehand.native-boundary-done',
  scope: 'conversation',
  version: 1,
  family: true,
  history: 'latest',
  fork: 'initial',
  initial: () => ({ branch: null, receipt: null }),
  checkpointWhen: () => true,
});
export const operation = (branch: ConversationId, generation: TaskId, assistant: EntryId) =>
  `round:${branch}:${generation}:${assistant}`;
export function deny(msg: string): never {
  throw new Error(`Native boundary: ${msg}`);
}

/** Do not ask the successful hooks how many hooks should have succeeded. Enumerate actual
 * tool rounds from the current native run's immutable prefix and compare Pi's own turn count.
 * Effective model messages may have omitted a previous round; never count those instead. */
export async function verifyRounds(
  api: Pick<HookApi, 'entries' | 'snapshot' | 'conversationId'>,
  ctx: Context,
  first: EntryId | undefined,
  cutoff: EntryId,
  turns: number | undefined,
) {
  if (first === undefined) {
    if (turns !== undefined && turns !== 0) deny('missing run start');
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
  if (round || (turns !== undefined && count !== turns)) deny('missing required boundary');
}
