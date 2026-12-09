import { defineExtension, defineTask, GenerationTask, hook, hookTask, ProviderDoc, section,
  type Conversation, type EntryId, type GenerationCheckpoint, type Harness } from '@earendil-works/pi-durable';
import type { Message } from '@earendil-works/pi-ai';
import { createShellTool } from '../freehand/bash.js';
import { ContextBridge, type BridgeOptions } from '../freehand/context-bridge.js';
import { fingerprint } from '../freehand/json.js';
import type { RequestGuard } from '../freehand/request-guard.js';

export const EDITABLE_PROMPT = `You are a coding agent in a minimal loop. You choose how to approach the task. Your tool is bash. The framework executes your tool calls and returns their results. Replying without a tool call ends the run.
Your editable context is the JSON file at the context path below. Its messages are your working history, not the immutable session log. You may remove complete tool rounds, edit unsigned text and tool output, reorder complete messages, or add user text summaries (role, content, timestamp). Preserve version, baseRevision and exportId. Preserve assistant/tool metadata, tool calls, signatures and opaque content verbatim, or remove whole items with their paired results. New images are not supported. System instructions and tool definitions are host-owned and are not in the file. Edits are imported after a tool round and before the next request; the editing round is appended afterward. Edit only with foreground commands, not detached or concurrent writers. Invalid edits are archived and reported; the last accepted view is retained.`;

export function createEditableProfile(directory: string, host: () => { harness: Harness; root: Conversation }, guard: RequestGuard, bridgeOptions: BridgeOptions = {}) {
  const bridge = new ContextBridge(directory, host, bridgeOptions);
  const Boundary = defineTask<{ cutoff: EntryId }, { phase: 'sync' }, null>({
    name: 'pi-freehand.context-boundary', version: 1, initial: () => ({ phase: 'sync' }),
    phases: { sync: async (task, runtime, context) => {
      await bridge.sync(task.input.cutoff, context);
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context);
    } },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
  });
  const extension = defineExtension({
    name: 'pi-freehand.editable', tools: [createShellTool(directory)], tasks: [Boundary],
    sections: [section('runtime', () => EDITABLE_PROMPT, { tag: false }),
      section('context', () => `Context path: ${JSON.stringify(bridge.path)}`, { tag: false }),
      section('cwd', (input) => input.env?.cwd)],
    hooks: [hook(GenerationTask, {
      beforeRequest: async ({ messages }, api, context) => {
        const { harness, root } = host();
        if (api.conversationId !== root.id) throw new Error('Editable context supports only the host root.');
        const task = await harness.getTask(api.taskId, context);
        if (task?.state.status !== 'running') throw new Error('Missing running generation.');
        const checkpoint = task.state.checkpoint as GenerationCheckpoint;
        if (checkpoint.phase !== 'request') throw new Error('Missing prepared request checkpoint.');
        const key = `pi-freehand.context.v1:${checkpoint.attempt}:${checkpoint.cutoff}`;
        let frozen = await api.memo<{ messagesJson: string }>(key, context);
        if (!frozen) {
          const raw = await root.context(context, { at: checkpoint.cutoff });
          if (fingerprint(messages) !== fingerprint(raw.messages)) throw new Error('Unexpected upstream context replacement.');
          const projection = await bridge.sync(checkpoint.cutoff, context);
          frozen = await api.memo(key, { messagesJson: JSON.stringify(projection) }, context);
        }
        const provider = await api.snapshot(ProviderDoc, api.conversationId, context);
        if (!provider?.sessionId) throw new Error('Missing durable provider session identity.');
        return { messages: guard.approve(JSON.parse(frozen.messagesJson) as Message[], { ...checkpoint.model, sessionId: provider.sessionId }) };
      },
      afterTools: (assistant, results) => ({ tasks: [hookTask(Boundary, { cutoff: results.at(-1) ?? assistant })] }),
      afterRun: (run) => ({ tasks: [hookTask(Boundary, { cutoff: run.last })] }),
    })],
  });
  return { extension, bridge };
}
