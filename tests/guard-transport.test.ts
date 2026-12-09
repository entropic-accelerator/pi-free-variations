/** Real OpenAI adapter + loopback HTTP, not a paid model test. */
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { SessionHost } from '../src/host.js';
import { resolveConfig } from '../src/config.js';

it('blocks HTTP dispatch on bridge failure but lets a valid editable request through the real adapter', async () => {
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()) as unknown);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const item = { type: 'message', id: 'msg_guard_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Approved', annotations: [] }] };
    const events = [
      { type: 'response.created', response: { id: 'resp_guard_test', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: 'Approved' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_guard_test', status: 'completed', output: [item], model: 'gpt-6-sol',
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
    ];
    events.forEach((event, sequence_number) => response.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`));
    response.end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No port');
  const parent = await mkdtemp(join(tmpdir(), 'guard-wire-'));
  try {
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const provider = openaiProvider(); const model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol')!, baseUrl };
    const models = createModels({ authContext: { env: async (name) => name === 'OPENAI_API_KEY' ? 'sk-local-test-not-a-real-key' : undefined, fileExists: async () => false } });
    models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
    for (const broken of [true, false]) {
      const config = await resolveConfig({ profile: 'editable', provider: 'openai', model: model.id, cwd: parent });
      const host = await SessionHost.open({ directory: join(parent, broken ? 'blocked' : 'approved'), config, models });
      try {
        if (broken) host.editableContext!.sync = async () => { throw new Error('failed context preparation'); };
        await host.submit(broken ? 'DO NOT SEND RAW HISTORY' : 'Valid request');
        const result = await host.wait();
        expect(result.submission.status).toBe(broken ? 'unanswered' : 'done');
        expect(requests).toHaveLength(broken ? 0 : 1);
        if (!broken) expect(result.answer).toBe('Approved');
      } finally { await host.close(); }
    }
    expect(JSON.stringify(requests)).not.toContain('DO NOT SEND RAW HISTORY');
    expect(JSON.stringify(requests)).toContain('Valid request');
  } finally {
    server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    await rm(parent, { recursive: true, force: true });
  }
});
