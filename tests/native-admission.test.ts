import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { obj } from '@earendil-works/pi-schema';
import { NativeAdmission } from '../src/freehand/native-admission.js';
import { createNativeScheduler } from '../src/freehand/native-scheduler.js';
import { createRequestGuard } from '../src/freehand/request-guard.js';

it('admits edited idle history and deduplicates retries independently per fork', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'admit-'));
  const models = createModels(), faux = fauxProvider(); models.setProvider(faux.provider);
  faux.setResponses(['a', 'b', 'fork'].map(x => fauxAssistantMessage(x)));
  const guard = createRequestGuard(models), registry = createRegistry(), errors: string[] = [];
  let h: Harness;
  const ext = createNativeScheduler({harness: () => h, sessionDir: directory, guard}); registry.install(ext);
  h = await Harness.open(await openNodeSqliteStorage(join(directory, 'db')), {
    registry, models: guard.models, settings: {retry:{enabled:false}, compaction:{enabled:false}},
    onReport: r => {if(r.kind === 'extension_error') errors.push(String(r.error));},
  }, ctx);
  try {
    const c = await h.root(ctx, {agent:{model:{provider:'faux',modelId:'faux-1'}, instructions:'Stable.',extensions:[ext]}});
    const a = new NativeAdmission(h,directory);
    const first = await a.submit(ctx,c.id,'same',{kind:'input',text:'First'});
    expect(first.status, JSON.stringify(errors)).toEqual('done');
    if (first.status !== 'done' || first.type !== 'input') throw new Error('Expected answer');
    const filePath = join(directory, 'sessions', String(c.id), 'context.json');
    const f = JSON.parse(await readFile(filePath,'utf8'));
    f.items[0].message.content = 'Revised'; await writeFile(filePath,JSON.stringify(f));
    const second = await a.submit(ctx,c.id,'next',{kind:'input',text:'Second'});
    expect(second.status, JSON.stringify(errors)).toEqual('done');
    expect((await c.context(ctx)).messages.some(m => m.role==='user' && m.content==='Revised')).toBe(true);
    await expect(a.submit(ctx,c.id,'same',{kind:'input',text:'First'})).resolves.toEqual(first);
    await expect(a.submit(ctx,c.id,'same',{kind:'input',text:'DIFFERENT'})).rejects.toThrow(/already used/);
    const child = await a.fork(ctx,c.id,first.entry);
    const continued = await a.submit(ctx,child,'same',{kind:'continue'});
    expect(continued.status, JSON.stringify(errors)).toEqual('done');
    expect(continued.submissionId).not.toEqual(first.submissionId);
    await expect(a.resume(ctx,child,'same')).resolves.toEqual(continued);
    await expect(a.submit(ctx,child,'done',{kind:'continue'})).resolves.toMatchObject({status:'unanswered',reason:'nothing_to_answer'});
    expect(faux.state.callCount).toEqual(3);
  } finally { await h.close(ctx); await rm(directory,{recursive:true,force:true}); }
});

it('will not bypass a failed tool boundary by admitting a fresh request on that branch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'admit-failure-'));
  const models = createModels(), faux = fauxProvider(); models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage([fauxToolCall('noop', {})], { stopReason: 'toolUse' })]);
  const guard = createRequestGuard(models), registry = createRegistry();
  let h: Harness;
  const ext = createNativeScheduler({ harness: () => h, sessionDir: directory, guard, faults: { receiptFault: () => 'failed' } });
  const tools = defineExtension({ name: 'test.tool', tools: [defineTool({ name: 'noop', description: 'No effect', parameters: obj({}), execute: async () => ({}) })] });
  registry.install(ext); registry.install(tools);
  h = await Harness.open(await openNodeSqliteStorage(join(directory, 'db')), {
    registry, models: guard.models, settings: { retry: { enabled: false }, compaction: { enabled: false } },
  }, ctx);
  try {
    const c = await h.root(ctx, {agent:{model:{provider:'faux',modelId:'faux-1'},extensions:[tools, ext]}});
    const a = new NativeAdmission(h,directory);
    await expect(a.submit(ctx,c.id,'broken',{kind:'input',text:'First'})).resolves.toMatchObject({status:'unanswered'});
    await expect(a.submit(ctx,c.id,'again',{kind:'continue'})).rejects.toThrow(/completed boundary/);
    await expect(a.submit(ctx,c.id,'fresh',{kind:'input',text:'Second'})).rejects.toThrow(/completed boundary/);
    expect(faux.state.callCount).toEqual(1);
  } finally { await h.close(ctx); await rm(directory,{recursive:true,force:true}); }
});
