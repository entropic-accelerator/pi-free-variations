import type { Message } from '@earendil-works/pi-ai';
import { canonical, jsonCopy } from './json.js';

export type HistoryMessage = Exclude<Message, { role: 'system' }>;
export type ContextEnvelope = { version: 1; baseRevision: number; exportId: string; messages: HistoryMessage[] };
/** A candidate violates a documented edit rule, not an internal or storage failure. */
export class EditValidationError extends Error {}
function fail(message: string): never { throw new EditValidationError(message); }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const header = (message: unknown): string => {
  if (!record(message)) return '';
  const { content: _content, ...rest } = message;
  return canonical(rest);
};

/** Conservative format: new text user summaries; existing assistant/tool metadata and opaque parts only. */
export function validateEdit(value: unknown, exported: ContextEnvelope, allowNewImages = false): HistoryMessage[] {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'baseRevision,exportId,messages,version' ||
    value.version !== 1 || value.baseRevision !== exported.baseRevision || value.exportId !== exported.exportId) {
    fail('stale or invalid envelope; preserve version, baseRevision and exportId');
  }
  if (!Array.isArray(value.messages)) fail('messages must be an array');
  const original = exported.messages;
  for (const message of value.messages) validateHistoryMessage(message, original, allowNewImages);
  const messages = jsonCopy(value.messages) as HistoryMessage[];
  validatePairs(messages);
  return messages;
}

/** Validate one item; an entry-addressed caller supplies only its actual source. */
export function validateHistoryMessage(message: unknown, original: readonly HistoryMessage[], allowNewImages = false): asserts message is HistoryMessage {
  if (!record(message) || !['user', 'assistant', 'toolResult'].includes(String(message.role))) fail('unsupported role; system messages are host-owned');
  if (!Number.isSafeInteger(message.timestamp) || (message.timestamp as number) < 0) fail('timestamp must be a nonnegative integer');
  const sources = original.filter((source) => header(source) === header(message));
  if (message.role === 'user') {
    if (Object.keys(message).sort().join(',') !== 'content,role,timestamp') fail('unsupported user fields');
    if (typeof message.content === 'string') return;
  } else if (!sources.length) fail('assistant/tool metadata must come from the exported history');
  if (!Array.isArray(message.content)) fail('content must be an array (or a user string)');
  for (const part of message.content) {
    if (!record(part)) fail('invalid content part');
    if (part.type === 'text' && typeof part.text === 'string' && Object.keys(part).sort().join(',') === 'text,type') continue;
    if (allowNewImages && message.role === 'user' && part.type === 'image' && typeof part.data === 'string' &&
      typeof part.mimeType === 'string' && Object.keys(part).sort().join(',') === 'data,mimeType,type') continue;
    // Preserve opaque signed text, thinking, calls and images verbatim, or remove them.
    // User images may be moved between user messages, but no new images are accepted yet.
    const candidates = message.role === 'user' ? original.filter((m) => m.role === 'user') : sources;
    if (!candidates.some((source) => Array.isArray(source.content) && source.content.some((old) => canonical(old) === canonical(part)))) {
      fail('new or changed opaque content is unsupported; preserve signatures, calls and images');
    }
    if (message.role === 'user' && part.type !== 'image' && part.type !== 'text') fail('invalid user content');
  }
}

export function validatePairs(messages: readonly HistoryMessage[]): void {
  const seen = new Set<string>();
  const pending = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'toolResult' && pending.size) fail('keep each tool call together with all of its results');
    if (message.role === 'assistant') {
      const calls = message.content.filter((p) => p.type === 'toolCall');
      if (message.stopReason === 'toolUse' && !calls.length) fail('remove the whole tool round, not just its calls');
      for (const call of calls) {
        if (seen.has(call.id)) fail('duplicate tool call ID');
        seen.add(call.id); pending.set(call.id, call.name);
      }
    } else if (message.role === 'toolResult') {
      if (pending.get(message.toolCallId) !== message.toolName) fail('orphan or mismatched tool result');
      pending.delete(message.toolCallId);
    }
  }
  if (pending.size) fail('missing tool results');
}

export const encodeEnvelope = (envelope: ContextEnvelope): string => `${JSON.stringify(envelope, null, 2)}\n`;
