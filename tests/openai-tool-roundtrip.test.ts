/** Local HTTP/SSE simulator, NOT a real LLM test. Exercises the real provider parser and shell. */
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { runSmoke } from '../src/smoke.js';

it('parses streamed OpenAI tool arguments, executes Bash, and sends the paired result back over HTTP', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'wire-smoke-'));
  const directory = join(parent, 'run');
  const requests: Record<string, unknown>[] = [];
  const failures: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      expect(request.url).toBe('/v1/responses');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      requests.push(body);
      if (requests.length > 2) throw new Error('Unexpected extra model request');
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let seq = 0;
      const event = (type: string, data: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
      const id = `resp_${requests.length}`;
      event('response.created', { response: { id, status: 'in_progress', output: [] } });
      let item;
      if (requests.length === 1) {
        expect(JSON.stringify(body)).toContain('timeout_s');
        const args = JSON.stringify({ command: "shasum -a 256 challenge.txt | awk '{print $1}' | tee answer.txt", timeout_s: 5 });
        item = { type: 'function_call', id: 'fc_smoke', call_id: 'call_smoke', name: 'bash', arguments: args, status: 'completed' };
        event('response.output_item.added', { output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } });
        event('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: args.slice(0, 30) });
        event('response.function_call_arguments.delta', { output_index: 0, item_id: item.id, delta: args.slice(30) });
        event('response.function_call_arguments.done', { output_index: 0, item_id: item.id, arguments: args });
      } else {
        const input = JSON.parse(await readFile(join(directory, 'smoke-input.json'), 'utf8')) as { expected: string };
        const result = (body.input as Record<string, unknown>[]).find((item) => item.type === 'function_call_output');
        expect(result?.call_id).toBe('call_smoke');
        expect(JSON.stringify(result?.output)).toContain(input.expected);
        item = { type: 'message', id: 'msg_smoke', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: input.expected, annotations: [] }] };
        event('response.output_item.added', { output_index: 0, item: { ...item, content: [], status: 'in_progress' } });
        event('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: input.expected });
      }
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', { response: { id, status: 'completed', output: [item], model: 'gpt-6-sol',
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
      } });
      response.end();
    } catch (error) {
      failures.push(error);
      response.destroy();
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const provider = openaiProvider();
  const model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol')!, baseUrl };
  const models = createModels({ authContext: {
    env: async (name) => name === 'OPENAI_API_KEY' ? 'sk-local-test-not-a-real-key' : undefined, fileExists: async () => false,
  } });
  models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
  expect(models.getModel('openai', 'gpt-6-sol')?.baseUrl).toBe(baseUrl);
  try {
    const report = await runSmoke({ models, provider: 'openai', model: 'gpt-6-sol', directory, deadlineMs: 5000 });
    expect(failures).toEqual([]);
    expect(report.passed).toBe(true);
    expect(requests).toHaveLength(2);
    expect(report.usage.models['openai/gpt-6-sol']?.input).toBe(200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(parent, { recursive: true, force: true });
  }
});
