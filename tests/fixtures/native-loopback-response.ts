import type { ServerResponse } from 'node:http';

// A single streamed Responses tool-call or answer, entirely local. Each request consumes
// exactly one scripted reply; unexpected generation is visible even if the CLI retries.
export function respond(res: ServerResponse, n: number, step: string | { command: string }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let seq = 0;
  const emit = (type: string, data: object) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const item =
    typeof step === 'string'
      ? {
          id: `msg_${n}`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: step, annotations: [] }],
        }
      : {
          id: `fc_${n}`,
          call_id: `call_${n}`,
          type: 'function_call',
          status: 'completed',
          name: 'bash',
          arguments: JSON.stringify({ command: step.command }),
        };
  const response = { id: `resp_${n}`, model: 'gpt-6-sol', output: [], status: 'in_progress' };
  emit('response.created', { response });
  emit('response.output_item.added', {
    output_index: 0,
    item: typeof step === 'string' ? { ...item, content: [] } : { ...item, arguments: '' },
  });
  if (typeof step === 'string')
    emit('response.output_text.delta', {
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: step,
    });
  else
    emit('response.function_call_arguments.done', {
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', {
    response: {
      ...response,
      output: [item],
      status: 'completed',
      usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
    },
  });
  res.end();
}
