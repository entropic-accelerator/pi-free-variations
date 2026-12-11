/** Branch accounting is *not* inherited. Its emitted text is ordinary native history. */
import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  defineDoc,
  defineDocFamily,
  UsageDoc,
  type Conversation,
  type Cursor,
  type EntryId,
} from '@earendil-works/pi-durable';
import { estimateWorkingTokens } from './meter.js';
import { NativeEditWriter } from './native-edit-writer.js';

const KIND = 'pi-freehand.native-meter';
type Boundary = 'round' | 'final';
const Meter = defineDoc<{ turns: number; started: number }>({
  kind: KIND,
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ turns: 0, started: Date.now() }),
  checkpointWhen: () => true,
});
const Emission = defineDocFamily<{ id: EntryId | null; at: EntryId | null; boundary: string }, null>({
  kind: `${KIND}-emission`,
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  family: true,
  initial: () => ({ id: null, at: null, boundary: '' }),
  checkpointWhen: () => true,
});

/** Start the branch clock before its first request. Safe to repeat on prepare/reopen. */
export function initializeNativeMeter(ctx: Context, c: Conversation) {
  return c.commit(async (tx) => {
    await tx.doc(Meter, c.id);
  }, ctx);
}

/** Pi 1.7 sums cost but retains the first totalFromProvider flag. Derive provenance from raw
 * responses, independent of context edits. Never count an inherited prefix as a child's spend. */
async function provenance(ctx: Context, c: Conversation, at: EntryId) {
  const byModel = new Map<string, { allReported: boolean; cost: number }>();
  let cursor: Cursor | undefined;
  do {
    const page = await c.entries({ maxEntryId: at, order: 'ascending' }, 256, cursor, ctx);
    for (const row of page.items) {
      if (row.conversationId !== c.id || row.kind !== 'pi.assistant') continue;
      for (const m of row.model ?? []) {
        if (m.role !== 'assistant') continue;
        const key = `${m.provider}/${m.model}`,
          r = byModel.get(key) ?? { allReported: true, cost: 0 };
        r.allReported &&= m.usage.cost.totalFromProvider === true;
        r.cost += m.usage.cost.total;
        byModel.set(key, r);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return byModel;
}

/** Meter after writer publication (round) or after a successful final answer. The caller
 * owns the exclusive branch writer. Dedupe the audit entry, then advance the published file
 * independently: a crash in between is repaired by repeating this operation. */
export async function recordNativeMeter(
  ctx: Context,
  c: Conversation,
  writer: NativeEditWriter,
  models: Pick<Models, 'getModel'>,
  assistant: EntryId,
  at: EntryId,
  boundary: Boundary,
): Promise<EntryId> {
  const key = String(assistant);
  const existing = await c.commit(async (tx) => {
    const emission = await tx.doc(Emission, c.id, key, null);
    if (emission.id !== null && (emission.at !== at || emission.boundary !== boundary))
      throw new Error('Native meter: reused assistant ID at a different boundary');
    return emission.id;
  }, ctx);
  let id = existing;
  if (id === null) {
    const view = await c.context(ctx, { at }),
      anchor = view.entries.at(-1),
      original = view.entries.find((e) => e.id === assistant);
    const msg = original?.model?.[0];
    if (
      !anchor ||
      anchor.id !== at ||
      anchor.conversationId !== c.id ||
      original?.conversationId !== c.id ||
      original.kind !== 'pi.assistant' ||
      original.model?.length !== 1 ||
      msg?.role !== 'assistant'
    )
      throw new Error('Native meter: invalid local assistant or boundary');
    const calls = msg.content.some((p) => p.type === 'toolCall');
    if (boundary === 'round') {
      const data = anchor.data;
      if (
        !calls ||
        anchor.kind !== 'pi-freehand.native-edit' ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        !Array.isArray(data.suffix) ||
        data.suffix[0] !== assistant
      )
        throw new Error('Native meter: mismatched tool receipt');
    } else if (
      calls ||
      assistant !== at ||
      view.contributions.at(-1)?.length !== 1 ||
      view.messages.at(-1) !== msg
    ) {
      throw new Error('Native meter: expected an unmodified final assistant');
    }
    const source = await provenance(ctx, c, at),
      contextEstimate = estimateWorkingTokens(view.messages);
    const model = models.getModel(msg.provider, msg.model);
    const window = model && model.contextWindow > 0 ? model.contextWindow : null;
    id = await c.commit(async (tx) => {
      const state = await tx.doc(Meter, c.id),
        emission = await tx.doc(Emission, c.id, key, null),
        ledger = await tx.doc(UsageDoc, c.id);
      if (emission.id !== null || (await tx.latestEntryId(c.id)) !== at)
        throw new Error('Native meter: stale boundary');
      let input = 0,
        cached = 0,
        output = 0,
        cost = 0,
        known = true,
        reported = true;
      for (const [k, usage] of Object.entries(ledger.models)) {
        input += usage.input + usage.cacheRead + usage.cacheWrite;
        cached += usage.cacheRead;
        output += usage.output;
        cost += usage.cost.total;
        const audit = source.get(k);
        if (!audit?.allReported || audit.cost !== usage.cost.total) {
          reported = false;
          const sep = k.indexOf('/'),
            priced = models.getModel(k.slice(0, sep), k.slice(sep + 1));
          if (!priced || !Object.values(priced.cost).some((v) => typeof v === 'number' && v > 0))
            known = false;
        }
      }
      const turn = state.turns + 1,
        now = Date.now(),
        elapsedMs = Math.max(0, now - state.started);
      const line = `[harness] turn ${turn} | context ~${contextEstimate} / ${window ?? '?'} tokens | total in ${input} (cached ${cached}) out ${output} | ${known ? `${reported ? '$' : '~$'}${cost.toFixed(6)}` : 'cost unknown'} | ${(elapsedMs / 1000).toFixed(1)}s elapsed`;
      const message: Message = { role: 'user', content: line, timestamp: now };
      // Represent a final meter immediately *before* the final answer. A trailing user
      // message would change native continue from nothing_to_answer to fresh inference.
      const placement =
        boundary === 'round'
          ? { model: [message] }
          : {
              edits: [
                {
                  target: assistant,
                  action: 'replace' as const,
                  messages: [message, msg satisfies AssistantMessage],
                },
              ],
            };
      const entry = await tx.appendEntry(c.id, {
        kind: KIND,
        ...placement,
        data: {
          turn,
          assistant,
          at,
          boundary,
          contextEstimate,
          window,
          input,
          cached,
          output,
          cost: known ? cost : null,
          costEstimated: !reported,
          elapsedMs,
          line,
        },
      });
      state.turns = turn;
      emission.id = entry.id;
      emission.at = at;
      emission.boundary = boundary;
      return entry.id;
    }, ctx);
  }
  const saved = id;
  await writer.advance(
    ctx,
    saved,
    (base, rows) => {
      const last = rows.at(-1);
      if (last?.id !== saved || last.kind !== KIND) return false;
      return (
        (rows.length === 1 && base === at) ||
        (boundary === 'final' &&
          rows.length === 2 &&
          rows[0]?.id === assistant &&
          rows[0].kind === 'pi.assistant')
      );
    },
    saved,
  );
  return saved;
}
