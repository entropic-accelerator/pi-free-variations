/** Real OpenAI Responses conversion and error parsing over loopback only; no live LLM. */
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { SessionHost } from '../src/host.js';
import { resolveConfig } from '../src/config.js';

function respond(response: ServerResponse, round: number, command?: string) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  let sequence_number = 0;
  const emit = (type: string, fields: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence_number++, ...fields })}\n\n`);
  const id = `resp_parity_${round}`;
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  const item = command ? { type: 'function_call', id: 'fc_image', call_id: 'call_image', name: 'bash', arguments: JSON.stringify({ command }), status: 'completed' }
    : { type: 'message', id: 'msg_parity', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Recovered via HTTP', annotations: [] }] };
  emit('response.output_item.added', { output_index: 0, item: command ? { ...item, arguments: '' } : { ...item, content: [] } });
  if (command) emit('response.function_call_arguments.done', { output_index: 0, item_id: item.id, arguments: JSON.stringify({ command }) });
  else emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: 'Recovered via HTTP' });
  emit('response.output_item.done', { output_index: 0, item });
  emit('response.completed', { response: { id, status: 'completed', output: [item], model: 'gpt-6-sol',
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 10 } } } });
  response.end();
}
it('sends normalized images and meters, then restores history after an actual HTTP content rejection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'parity-wire-'));
  const bytes = Buffer.alloc(58); bytes.write('BM'); bytes.writeUInt32LE(58, 2); bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14); bytes.writeInt32LE(1, 18); bytes.writeInt32LE(1, 22); bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(24, 28); bytes[56] = 255;
  const script = `const fs=require('fs');const p=${JSON.stringify(join(directory, 'transcript.json'))};const d=JSON.parse(fs.readFileSync(p));d.messages=[{role:'user',timestamp:1,content:[{type:'image',mimeType:'image/bmp',data:'${bytes.toString('base64')}'}]}];fs.writeFileSync(p,JSON.stringify(d));`;
  const command = `node -e '${script.replaceAll("'", "'\\''")}'`;
  let calls = 0; const failures: unknown[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: { type?: string; role?: string; content?: { type: string; image_url?: string }[] }[]; previous_response_id?: string };
      calls++; expect(body.previous_response_id).toBeUndefined();
      const images = body.input.flatMap((item) => item.content ?? []).filter((part) => part.type === 'input_image');
      if (calls === 1) respond(response, calls, command);
      else if (calls === 2) {
        expect(images).toHaveLength(1); expect(images[0]!.image_url).toMatch(/^data:image\/png;base64,/);
        expect(JSON.stringify(body)).toContain('[harness] turn 1');
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'invalid_image', message: 'input[0].content invalid image data' } }));
      } else {
        expect(calls).toBe(3); expect(images).toHaveLength(0);
        expect(JSON.stringify(body)).toContain('Original task'); expect(JSON.stringify(body)).toContain('retrying once');
        expect(body.input.some((item) => item.type === 'function_call_output')).toBe(true);
        respond(response, calls);
      }
    } catch (error) { failures.push(error); response.writeHead(400); response.end('test assertion failed'); }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  let host: SessionHost | undefined;
  try {
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('No port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const provider = openaiProvider(); const model = { ...provider.getModels().find((m) => m.id === 'gpt-6-sol')!, baseUrl };
    const models = createModels({ authContext: { env: async (name) => name === 'OPENAI_API_KEY' ? 'sk-local-test-not-a-real-key' : undefined, fileExists: async () => false } });
    models.setProvider({ ...provider, baseUrl, getModels: () => [model], getAllModels: () => [model] });
    const config = await resolveConfig({ profile: 'freehand', provider: 'openai', model: model.id, cwd: directory });
    host = await SessionHost.open({ directory, config, models }); await host.submit('Original task');
    const result = await host.wait();
    expect(failures).toEqual([]); expect(result.answer, JSON.stringify(result.submission)).toBe('Recovered via HTTP'); expect(calls).toBe(3);
    const meter = (await host.inspect()).meter!;
    const records = Object.values(meter.records);
    expect(records.map((record) => [record.input, record.cached, record.output])).toEqual([[100, 10, 20], [200, 20, 40]]);
    expect(records[1]!.cost).toBeGreaterThan(0);
  } finally {
    await host?.close(); server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done()));
    await rm(directory, { recursive: true, force: true });
  }
});
