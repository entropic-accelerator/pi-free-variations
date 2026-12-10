import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { SessionHost } from '../src/host.js';
import { resolveConfig } from '../src/config.js';
import { MeterDoc, estimateWorkingTokens, allCostsReported } from '../src/freehand/meter.js';
import { RecoveryDoc, rejectsEditedHistory } from '../src/freehand/recovery.js';
import { HeadTail } from '../src/freehand/head-tail.js';
import type { ContextEnvelope } from '../src/freehand/context-format.js';
const hosts: SessionHost[] = [], dirs: string[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.close())); await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function fixture(images = true) {
  const dir = await mkdtemp(join(tmpdir(), 'full-freehand-')); dirs.push(dir);
  const faux = fauxProvider({ tokensPerSecond: 100_000, models: [{ id: 'faux-1', input: images ? ['text', 'image'] : ['text'], contextWindow: 100_000 }] });
  const models = createModels(); models.setProvider(faux.provider);
  const config = await resolveConfig({ profile: 'freehand', provider: 'faux', model: 'faux-1', cwd: dir });
  const lines: string[] = [];
  const open = async (existing = false) => { const host = await SessionHost.open({ directory: dir, config, models, existing, onMeter: (line) => lines.push(line) }); hosts.push(host); return host; };
  const path = join(dir, 'transcript.json');
  const read = async (): Promise<ContextEnvelope> => JSON.parse(await readFile(path, 'utf8')) as ContextEnvelope;
  const editCommand = (expression: string) => {
    const script = `const fs=require('fs');const p=${JSON.stringify(path)};const d=JSON.parse(fs.readFileSync(p,'utf8'));${expression};fs.writeFileSync(p,JSON.stringify(d));`;
    return `node -e '${script.replaceAll("'", "'\\''")}'`;
  };
  return { dir, faux, models, config, lines, open, path, read, editCommand };
}
function bash(command: string) { return fauxAssistantMessage([fauxToolCall('bash', { command })], { stopReason: 'toolUse' }); }
const rejection = 'OpenAI API error (400): messages[0].content has invalid type';

it('exports one durable factual meter per completed turn, including final, and estimates the edited view', async () => {
  const f = await fixture(); const host = await f.open();
  let systems = '';
  f.faux.setResponses([
    (request) => { systems = JSON.stringify(request.messages.filter((m) => m.role === 'system')); return bash(f.editCommand("d.messages=[{role:'user',content:'Short summary',timestamp:1}]")); },
    (request) => {
      expect(JSON.stringify(request.messages.filter((m) => m.role === 'system'))).toBe(systems);
      const meters = request.messages.filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[harness] turn'));
      expect(meters).toHaveLength(1); expect(meters[0]?.content).toContain('context ~');
      expect(JSON.stringify(request.messages)).not.toContain('long original '.repeat(100));
      return fauxAssistantMessage('Finished');
    },
  ]);
  await host.submit('long original '.repeat(4000)); expect((await host.wait()).answer).toBe('Finished');
  const meter = (await host.harness.snapshot(MeterDoc, host.root.id, ctx))!;
  expect(Object.values(meter.records).map((m) => m.turn)).toEqual([1, 2]);
  expect(Object.values(meter.records)[0]!.contextEstimate).toBeLessThan(5000);
  expect(f.lines).toHaveLength(2);
  expect(Object.values(meter.records).every((record) => record.cost === null && record.line.includes('cost unknown'))).toBe(true);
  const exported = await f.read(); expect(exported.messages.at(-1)?.content).toContain('[harness] turn 2');
  expect((await host.entries()).filter((e) => e.kind === 'pi-freehand.meter')).toHaveLength(2);
  await host.close(); const reopened = await f.open(true); await reopened.wait();
  expect(await f.read()).toEqual(exported); expect(f.faux.state.callCount).toBe(2); expect(f.lines).toHaveLength(2);
});

it('rolls back a rejected edit once, keeps its Bash round, and durably resumes the continuation', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([
    bash(f.editCommand("d.messages=[{role:'user',content:'Provider-rejected summary',timestamp:1}]")),
    (request) => { expect(JSON.stringify(request.messages)).toContain('Provider-rejected summary'); return fauxAssistantMessage('', { stopReason: 'error', errorMessage: rejection }); },
    (request) => {
      expect(request.messages.some((m) => m.role === 'user' && m.content === 'Original task')).toBe(true);
      expect(request.messages.some((m) => m.role === 'user' && m.content === 'Provider-rejected summary')).toBe(false);
      expect(request.messages.filter((m) => m.role === 'toolResult')).toHaveLength(1);
      expect(JSON.stringify(request.messages)).toContain('retrying once'); return fauxAssistantMessage('Recovered answer');
    },
  ]);
  const original = await host.submit('Original task'); const result = await host.wait();
  const usage = result.usage.models['faux/faux-1']!;
  const meter = Object.values((await host.harness.snapshot(MeterDoc, host.root.id, ctx))!.records).at(-1)!;
  expect(meter.input).toBe(usage.input + usage.cacheRead + usage.cacheWrite); // includes the failed attempt's reported tokens
  expect(result.answer).toBe('Recovered answer'); expect(result.submission.type).toBe('continue');
  expect((await (await host.harness.submission(original, ctx))!.status(ctx)).status).toBe('unanswered');
  const recovery = (await host.harness.snapshot(RecoveryDoc, host.root.id, ctx))!;
  expect(recovery.failed).toBe(original); expect(recovery.continuation).toBe(result.submission.id);
  expect((await readdir(join(f.dir, 'context-rejected'))).some((name) => name.startsWith('provider-rejected-'))).toBe(true);
  expect((await host.entries()).filter((e) => e.kind === 'pi.tool-result')).toHaveLength(1);
  await host.close(); const reopened = await f.open(true);
  expect((await reopened.wait()).answer).toBe('Recovered answer'); expect(f.faux.state.callCount).toBe(3);
});

it('does not roll back a later unrelated failure after the edited context was accepted', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([bash(f.editCommand("d.messages=[{role:'user',content:'Accepted summary',timestamp:1}]")), bash('printf accepted'),
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: rejection })]);
  await host.submit('Original task'); expect((await host.wait()).submission.status).toBe('unanswered');
  expect(f.faux.state.callCount).toBe(3);
  expect((await host.editableContext!.state(ctx))?.validation).toBeNull();
  expect((await host.harness.snapshot(RecoveryDoc, host.root.id, ctx))?.continuation).toBeUndefined();
});

it.each(['OpenAI API error (401): invalid API key', 'OpenAI API error (429): rate limit', 'OpenAI API error (400): reasoning_effort invalid', 'OpenAI API error (400): maximum context length exceeded', 'OpenAI API error (400): unknown model', 'network timeout'])('does not recover unrelated error %s', async (error) => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([bash(f.editCommand("d.messages=[{role:'user',content:'Summary',timestamp:1}]")), fauxAssistantMessage('', { stopReason: 'error', errorMessage: error })]);
  await host.submit('Original'); expect((await host.wait()).submission.status).toBe('unanswered'); expect(f.faux.state.callCount).toBe(2);
  expect((await f.read()).messages[0]?.content).toBe('Summary');
});

it('does not try a second rollback after a recovery request fails', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([bash(f.editCommand("d.messages=[{role:'user',content:'Summary',timestamp:1}]")),
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: rejection }), fauxAssistantMessage('', { stopReason: 'error', errorMessage: rejection })]);
  await host.submit('Original'); expect((await host.wait()).submission.status).toBe('unanswered');
  await host.close(); const reopened = await f.open(true); expect((await reopened.wait()).submission.status).toBe('unanswered');
  expect(f.faux.state.callCount).toBe(3);
});

function bmp(): string {
  const bytes = Buffer.alloc(58); bytes.write('BM'); bytes.writeUInt32LE(58, 2); bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14); bytes.writeInt32LE(1, 18); bytes.writeInt32LE(1, 22); bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(24, 28); bytes[56] = 255;
  return bytes.toString('base64');
}
it('adds an image through real Bash and normalizes it into provider-ready PNG', async () => {
  const f = await fixture(); const host = await f.open();
  const image = { type: 'image', mimeType: 'image/bmp', data: bmp() };
  f.faux.setResponses([
    bash(f.editCommand(`d.messages.push({role:'user',timestamp:1,content:[${JSON.stringify(image)}]})`)),
    (request) => {
      const images = request.messages.flatMap((m) => typeof m.content === 'string' ? [] : m.content.filter((p) => p.type === 'image'));
      expect(images).toHaveLength(1); expect(images[0]?.mimeType).toBe('image/png');
      expect(Buffer.from(images[0]!.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
      expect(JSON.stringify(request.messages)).toContain('Converted from image/bmp');
      return fauxAssistantMessage('Image viewed');
    },
  ]);
  await host.submit('View the image'); const result = await host.wait(); expect(result.answer, JSON.stringify(result.submission) + JSON.stringify(await f.read())).toBe('Image viewed');
  const saved = await f.read(); await host.close(); const reopened = await f.open(true); await reopened.wait(); expect(await f.read()).toEqual(saved);
});
it.each([true, false])('rejects an invalid image edit without losing valid history (image model=%s)', async (supportsImages) => {
  const f = await fixture(supportsImages); const host = await f.open();
  f.faux.setResponses([bash(f.editCommand(`d.messages=[{role:'user',timestamp:1,content:[{type:'image',mimeType:'image/png',data:'not an image'}]}]`)),
    (request) => { expect(JSON.stringify(request.messages)).toContain('Original task'); expect(JSON.stringify(request.messages)).toContain('Rejected transcript edit');
      expect(request.messages.some((m) => typeof m.content !== 'string' && m.content.some((p) => p.type === 'image'))).toBe(false); return fauxAssistantMessage('Rejected'); }]);
  await host.submit('Original task'); expect((await host.wait()).answer).toBe('Rejected');
});

it('keeps Unicode head and tail plus full output, rather than a byte/line tail', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([bash(`node -e 'process.stdout.write("BEGIN"+"😀".repeat(45000)+"END")'`), (request) => {
    const result = request.messages.find((m) => m.role === 'toolResult')!;
    const text = result.content.filter((p) => p.type === 'text').map((p) => p.text).join('');
    expect(text).toContain('BEGIN'); expect(text).toContain('END'); expect(text).toContain('5008 chars truncated');
    expect(Array.from(text).filter((c) => c === '😀')).toHaveLength(39992);
    return fauxAssistantMessage('Truncated');
  }]);
  await host.submit('Print'); const result = await host.wait(); expect(result.answer, JSON.stringify(result.submission)).toBe('Truncated');
  const outputs = await readdir(join(f.dir, 'outputs')); expect(Array.from(await readFile(join(f.dir, 'outputs', outputs[0]!), 'utf8'))).toHaveLength(45008);
});

it('counts images rather than their encoded bytes and refuses vague rejection attribution', () => {
  const measure = (data: string) => estimateWorkingTokens([{ role: 'user', timestamp: 1, content: [{ type: 'image', data, mimeType: 'image/png' }] }]);
  expect(measure('tiny')).toBe(measure('x'.repeat(1_000_000)));
  expect(rejectsEditedHistory('HTTP 400: bad request')).toBe(false);
  expect(rejectsEditedHistory('HTTP 500: invalid_request_error input[0].content invalid type')).toBe(false);
  expect(rejectsEditedHistory('HTTP 400: messages[0].content invalid: input token count exceeds limit')).toBe(false);
  expect(rejectsEditedHistory('HTTP 422: input[0].content missing field')).toBe(true);
  const output = new HeadTail(10); output.push('ab😀'); output.push('defghijk'); expect(output.text('log')).toContain('ab😀de'); expect(output.text('log')).toContain('ghijk');
});

it('snapshots the whole effective initial request without inherited coding guidance', async () => {
  const f = await fixture(); const host = await f.open();
  f.faux.setResponses([(request) => {
    const normalized = JSON.stringify(request.messages, (key, value: unknown) => key === 'timestamp' ? 0 : value, 2)
      .replaceAll(host.directory, '<session>').replaceAll(f.dir, '<session>');
    expect(normalized).toMatchSnapshot();
    expect(request.messages.flatMap((m) => m.role === 'system' ? m.toolsAdded ?? [] : []).map((tool) => tool.name)).toEqual(['bash']);
    return fauxAssistantMessage('Done');
  }]);
  await host.submit('Hello.'); expect((await host.wait()).answer).toBe('Done');
});

it('never labels mixed or missing cost provenance as an exact provider total', () => {
  const base = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  expect(allCostsReported([{ ...base, totalFromProvider: true }])).toBe(true);
  expect(allCostsReported([{ ...base, totalFromProvider: true }, base])).toBe(false);
  expect(allCostsReported([base, { ...base, totalFromProvider: true }])).toBe(false);
  expect(allCostsReported([])).toBe(false);
});
