import { expect, it } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { validateEdit, type ContextEnvelope } from '../src/freehand/context-format.js';
const call = fauxToolCall('bash', { command: 'printf original' }, { id: 'call-one' });
const exported: ContextEnvelope = { version: 1, baseRevision: 4, exportId: 'export-four', messages: [
  { role: 'user', content: 'Original task', timestamp: 1 },
  fauxAssistantMessage([{ type: 'thinking', thinking: 'opaque', thinkingSignature: 'signature' }, call], { stopReason: 'toolUse', timestamp: 2 }),
  { role: 'toolResult', toolCallId: call.id, toolName: 'bash', content: [{ type: 'text', text: 'Long output' }], isError: false, timestamp: 3 },
] };
it('allows removing complete rounds, new user summaries, and unsigned output edits', () => {
  const pruned = { ...exported, messages: [{ role: 'user', content: 'Short summary', timestamp: 1 }] };
  expect(validateEdit(pruned, exported)).toEqual(pruned.messages);
  const condensed = structuredClone(exported);
  condensed.messages[2]!.content = [{ type: 'text', text: 'Short output' }];
  expect(validateEdit(condensed, exported)).toEqual(condensed.messages);
});
it.each(['orphan', 'missing', 'interleaved', 'duplicate', 'arguments', 'signature', 'metadata', 'new-assistant', 'user-fields', 'envelope-fields'])('rejects %s changes', (kind) => {
  const edited = structuredClone(exported);
  const assistant = edited.messages[1]!;
  if (assistant.role !== 'assistant') throw new Error('fixture');
  if (kind === 'orphan') edited.messages.splice(1, 1);
  if (kind === 'missing') edited.messages.pop();
  if (kind === 'interleaved') edited.messages.splice(2, 0, { role: 'user', content: 'break', timestamp: 4 });
  if (kind === 'duplicate') edited.messages.push(...structuredClone(edited.messages.slice(1)));
  if (kind === 'arguments') assistant.content[1] = { ...call, arguments: { command: 'changed' } };
  if (kind === 'signature') assistant.content[0] = { type: 'thinking', thinking: 'changed', thinkingSignature: 'signature' };
  if (kind === 'metadata') assistant.model = 'another-model';
  if (kind === 'new-assistant') edited.messages.push(fauxAssistantMessage('invented', { timestamp: 999 }));
  if (kind === 'user-fields') Object.assign(edited.messages[0]!, { toolsAdded: [] });
  if (kind === 'envelope-fields') Object.assign(edited, { extra: 'field' });
  expect(() => validateEdit(edited, exported)).toThrow();
});
it('preserves existing images exactly, but does not accept new image data', () => {
  const image = { type: 'image' as const, data: 'existing-image', mimeType: 'image/png' };
  const base: ContextEnvelope = { ...exported, messages: [{ role: 'user', content: [image], timestamp: 1 }] };
  expect(validateEdit(base, base)).toEqual(base.messages);
  const edited = { ...base, messages: [{ role: 'user', content: [{ ...image, data: 'new-image' }], timestamp: 1 }] };
  expect(() => validateEdit(edited, base)).toThrow(/opaque/);
});
