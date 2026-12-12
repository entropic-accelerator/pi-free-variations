/** Explicit compaction for the native host. Selection, request construction, usage accounting,
 * placement and task terminal semantics are stock Pi Durable 1.7.0's CompactionTask. */
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import {
  CompactionTask,
  DEFAULT_COMPACTION_POLICY,
  DEFAULT_HARNESS_IDENTITY,
  defineExtension,
  hook,
  ProviderDoc,
  type Conversation,
  type ConversationId,
  type CompactionResult,
  type Harness,
  type TaskId,
} from '@earendil-works/pi-durable';
import { digest } from './json.js';
import type { RequestGuard } from './request-guard.js';

// Verify the immutable prompt framing independently; the model receives only the actual request
// constructed by Pi, never a substitute. Hashes of SUMMARIZATION_SYSTEM_PROMPT and SUMMARIZATION_PROMPT
// from the pinned package's dist/harness/compaction.js. A change to either fails closed.
const SYSTEM = 'c464889dcfa60441e642f291445b49523f263e6fb2725d0c25075543a2ec3f8f';
const RUBRIC = '46f560ac0c0d9ce666fb757bb3c09fb2f1b848f8fe4b93f440407901651ea570';
function serialize(messages: readonly Message[]) {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const text =
      typeof m.content === 'string'
        ? m.content
        : m.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    if (text || (m.role === 'assistant' && m.content.some((b) => b.type === 'text'))) {
      if (m.role === 'toolResult')
        lines.push(
          `[Tool result]: ${text.length <= 2000 ? text : text.slice(0, 2000) + '\n\n[... ' + (text.length - 2000) + ' more characters truncated]'}`,
        );
      else lines.push(`[${m.role === 'assistant' ? 'Assistant' : 'User'}]: ${text}`);
    }
    if (m.role === 'assistant') {
      const calls = m.content.flatMap((b) =>
        b.type === 'toolCall'
          ? [
              `${b.name}(${Object.entries(b.arguments)
                .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                .join(', ')})`,
            ]
          : [],
      );
      if (calls.length) lines.push(`[Assistant tool calls]: ${calls.join('; ')}`);
    }
  }
  return `<conversation>\n${lines.join('\n\n')}\n</conversation>\n\n`;
}

export function createManualCompaction(guard: RequestGuard, harness: () => Harness) {
  type Pending = {
    c: Conversation;
    instructions?: string;
    task: Promise<TaskId<CompactionResult>>;
    revoke?: () => void;
  };
  const pending = new Map<ConversationId, Pending>();
  const extension = defineExtension({
    name: 'pi-freehand.native-manual-compaction',
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (selection, api, ctx) => {
          const p = pending.get(api.conversationId);
          // beforeCompact is invoked only after Pi selects a nonempty prefix. Never let a different
          // native task use a permit, even when its branch and caller-supplied focus are identical.
          if (
            !p ||
            selection.reason !== 'manual' ||
            selection.instructions !== p.instructions ||
            (await p.task) !== api.taskId ||
            !ctx.abortSignal ||
            ctx.abortSignal.aborted
          )
            return;
          const [task, provider, agent] = await Promise.all([
            harness().getTask(api.taskId, ctx),
            api.snapshot(ProviderDoc, api.conversationId, ctx),
            p.c.agent(ctx),
          ]);
          if (
            !task ||
            task.kind !== CompactionTask.definition.name ||
            task.owner !== undefined ||
            task.conversationId !== api.conversationId ||
            task.state.status !== 'running' ||
            !provider ||
            !agent.model ||
            agent.compaction?.enabled !== false
          )
            return;
          const expectedModel = api.models.getModel(agent.model.provider, agent.model.modelId);
          if (!expectedModel) return;
          // The preview exposes retention only, never a caller-controlled
          // stream transform, identity, or per-model summary budget.
          const budget = Math.floor(0.8 * (agent.compaction.reserveTokens ?? DEFAULT_COMPACTION_POLICY.reserveTokens));
          const maxTokens = expectedModel.maxTokens > 0 ? Math.min(budget, expectedModel.maxTokens) : budget;
          const start = serialize(selection.messages);
          const focus = p.instructions === undefined ? '' : `\n\nAdditional focus: ${p.instructions}`;
          const allowedOptions = new Set([
            'identity',
            'telemetry',
            'signal',
            'maxTokens',
            'sessionId',
            'cacheRetention',
            'reasoning',
          ]);
          p.revoke = guard.approveManualSummary(ctx.abortSignal, (model, request, opts) => {
            if (
              pending.get(api.conversationId) !== p ||
              !opts ||
              opts.sessionId !== provider.sessionId ||
              opts.cacheRetention !== 'none' ||
              !isDeepStrictEqual(model, expectedModel) ||
              opts.maxTokens !== maxTokens ||
              opts.telemetry !== ctx.telemetry ||
              !isDeepStrictEqual(opts.identity, DEFAULT_HARNESS_IDENTITY) ||
              opts.reasoning !== (agent.thinkingLevel === 'off' ? undefined : agent.thinkingLevel) ||
              Object.keys(opts).some((k) => !allowedOptions.has(k)) ||
              Object.keys(request).length !== 1 ||
              request.messages.length !== 2
            )
              return false;
            const [sys, user] = request.messages;
            if (
              sys?.role !== 'system' ||
              typeof sys.content !== 'string' ||
              digest(sys.content) !== SYSTEM ||
              user?.role !== 'user' ||
              !Array.isArray(user.content) ||
              user.content[0]?.type !== 'text'
            )
              return false;
            const t = user.content[0].text;
            if (
              !t.startsWith(start) ||
              !t.endsWith(focus) ||
              digest(t.slice(start.length, t.length - focus.length)) !== RUBRIC
            )
              return false;
            const timestamp = sys.timestamp;
            return (
              Number.isFinite(timestamp) &&
              isDeepStrictEqual(request, {
                messages: [
                  { role: 'system', content: sys.content, timestamp },
                  { role: 'user', content: [{ type: 'text', text: t }], timestamp },
                ],
              })
            );
          });
        },
      }),
    ],
  });
  return {
    extension,
    async run(c: Conversation, instructions: string | undefined, ctx: Context): Promise<CompactionResult> {
      if (pending.has(c.id)) throw new Error('Manual compaction already in progress');
      const task = c.compact(instructions, ctx);
      const p: Pending = { c, ...(instructions === undefined ? {} : { instructions }), task };
      pending.set(c.id, p);
      try {
        const result = (await harness().waitForTask(await task, ctx)).state.outcome;
        if (result.status !== 'completed')
          throw new Error(
            `Manual compaction ${result.status}: ${'error' in result ? result.error.message : 'aborted'}`,
          );
        if (result.result.submissionId !== undefined) {
          const sub = await harness().submission(result.result.submissionId, ctx);
          if ((await sub?.wait(ctx))?.status !== 'done')
            throw new Error('Manual compaction summary not placed');
        }
        await c.waitForIdle(ctx);
        return result.result;
      } finally {
        p.revoke?.();
        pending.delete(c.id);
      }
    },
  };
}
