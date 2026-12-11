/** Public API only. No submissions, scheduler, model calls or tools. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

const dir = await mkdtemp(join(tmpdir(), 'pi-context-check-'));
const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
const faux = fauxProvider(); models.setProvider(faux.provider);
const open = async () => Harness.open(await openNodeSqliteStorage(join(dir, 's.sqlite')), {models, registry: createRegistry()}, ctx);
let h;
try {
  h = await open();
  const root = await h.root(ctx, {agent:{model:{provider:'faux',modelId:'faux-1'}}});
  const append = (conv, draft) => conv.commit(tx => tx.appendEntry(conv.id, draft), ctx);
  const u = content => ({role:'user', content, timestamp:1});
  const put = (conv, ...model) => append(conv,{kind:'probe.messages',model});
  const omit = target => ({target,action:'omit'});
  const replace = (target, ...messages) => ({target,action:'replace',messages});
  const edit = (conv, ...edits) => append(conv,{kind:'probe.edit',edits});
  const view = (conv, at) => conv.context(ctx, at === undefined ? {} : {at});
  const fork = (conv, at) => conv.fork(at,{ownership:{kind:'ownerless'}},ctx);
  const base = (await view(root)).messages;
  const seed = await put(root, u('keep'), u('long A'));
  const call = fauxAssistantMessage([fauxToolCall('look',{}, {id:'c1'})],{stopReason:'toolUse',timestamp:1});
  const res = {role:'toolResult',toolCallId:'c1',toolName:'look',content:[{type:'text',text:'long B'}],isError:false,timestamp:1};
  const assistant = await put(root,call), result = await put(root,res);
  const tail = await put(root,u('newer input')); // last entry before edit commit
  const originals = structuredClone([seed,assistant,result,tail]);
  const expected = (...msgs) => [...base,...msgs];
  const raw = expected(u('keep'),u('long A'),call,res,u('newer input'));
  const summarized = text => expected(u('keep'),u(text),u('newer input'));
  const eq = async (conv, at, msgs) => assert.deepEqual((await view(conv,at)).messages,msgs);
  await eq(root,tail.id,raw);
  const edited = await edit(root,replace(seed.id,u('keep'),u('summary 1')),omit(assistant.id),omit(result.id));
  await eq(root,edited.id,summarized('summary 1'));
  const rev = await view(root,edited.id);
  const effective = rev.contributions[rev.entries.findIndex(e => e.id === seed.id)];
  const later = await edit(root,replace(seed.id,effective[0],u('parent revision')));
  const before = await fork(root,tail.id), after = await fork(root,edited.id);
  await eq(before,undefined,raw); await eq(after,undefined,summarized('summary 1'));
  const childEdit = await edit(after,replace(seed.id,u('keep'),u('child revision')));
  await eq(after,undefined,summarized('child revision')); await eq(root,undefined,summarized('parent revision'));
  await eq(after,edited.id,summarized('summary 1')); await eq(root,tail.id,raw);
  await assert.rejects(view(after,later.id),/not visible/);
  const ancestorFork = await fork(after,tail.id);
  await eq(ancestorFork,undefined,raw);
  const checkOriginals = async conv => {
    const history = (await conv.entries({order:'ascending'},100,undefined,ctx)).items;
    for (const record of originals) assert.deepEqual(history.find(e=>e.id===record.id),record);
  };
  await checkOriginals(root); await checkOriginals(after);
  await h.close(ctx); h = undefined; h = await open();
  const reopened = id => h.conversation(id,ctx);
  await eq(await reopened(root.id),undefined,summarized('parent revision'));
  await eq(await reopened(after.id),undefined,summarized('child revision'));
  await eq(await reopened(before.id),undefined,raw);
  await checkOriginals(await reopened(after.id));
  assert.equal(faux.state.callCount,0);
  console.log(JSON.stringify({pass:true, node:process.version, conversations:{root:root.id,before:before.id,after:after.id,ancestorFork:ancestorFork.id},entries:{seed:seed.id,assistant:assistant.id,result:result.id,tail:tail.id,edit:edited.id,parentRevision:later.id,childRevision:childEdit.id},fauxCalls:faux.state.callCount}));
} finally {try {await h?.close(ctx);} finally {await rm(dir,{recursive:true,force:true});}}
