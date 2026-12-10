/** Real adapter over loopback, not a live LLM or paid benchmark. */
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { budgetModels, type DispatchEvent } from '../src/benchmark/budget.js';
import { dispatchMetrics } from '../src/benchmark/runner.js';
it('caps the real OpenAI payload, accounts cache and estimated cost, then blocks more HTTP requests', async () => {
  const payloads: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
    payloads.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }); let sequence_number = 0;
    const emit = (type: string, fields: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence_number++, ...fields })}\n\n`);
    const item = { type: 'message', id: 'msg_bench', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
    emit('response.created', { response: { id: 'resp_bench', status: 'in_progress', output: [] } });
    emit('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
    emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: 'OK' });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.completed', { response: { id: 'resp_bench', status: 'completed', output: [item], model: 'gpt-6-sol', usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 10 } } } });
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`, provider = openaiProvider();
    const model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol')!, baseUrl };
    const models = createModels({ authContext: { env: async (name) => name === 'OPENAI_API_KEY' ? 'sk-local-test-not-a-real-key' : undefined, fileExists: async () => false } });
    models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
    const events: DispatchEvent[] = [];
    const limited = budgetModels(models, { maxRequests: 8, maxOutputTokens: 32, maxTurns: 8, deadlineMs: 10_000, maxCostUsd: 0.000001 }, (event) => events.push(event));
    const result = await limited.models.completeSimple(model, { messages: [{ role: 'user', content: 'Test', timestamp: 1 }] }, { maxTokens: 1000 });
    expect(result.stopReason, result.errorMessage).toBe('stop'); expect(payloads).toHaveLength(1); expect(payloads[0]!.max_output_tokens).toBe(32);
    expect(() => limited.models.streamSimple(model, { messages: [] })).toThrow(/cost_threshold/); expect(payloads).toHaveLength(1);
    const metrics = dispatchMetrics(events); expect(metrics.inputTokens).toBe(90); expect(metrics.outputTokens).toBe(20); expect(metrics.cacheReadTokens).toBe(10);
    expect(metrics.reportedCostUsd).toBeGreaterThan(0); expect(metrics.costEstimated).toBe(true); expect(metrics.accountingIncomplete).toBe(false);
  } finally { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
});
