import { expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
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
