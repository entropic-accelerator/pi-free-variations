// Isolated SQLite fixture; never start the scheduler or install an inference credential.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { validateEdit } from '../../dist/freehand/context-format.js';

const dir = await mkdtemp(join(tmpdir(), 'pi-placement-'));
const models = createModels({authContext:{env:async()=>undefined,fileExists:async()=>false}});
const faux = fauxProvider(); models.setProvider(faux.provider);
let h;
try {
  h = await Harness.open(await openNodeSqliteStorage(join(dir,'db')), {models,registry:createRegistry()},ctx);
  const root = await h.root(ctx,{agent:{model:{provider:'faux',modelId:'faux-1'}}});
  const append = (c,draft) => c.commit(tx=>tx.appendEntry(c.id,draft),ctx);
  const put = (...model) => append(root,{kind:'placement.seed',model});
  const fork = (c,at) => c.fork(at,{ownership:{kind:'ownerless'}},ctx);
  const base = (await root.context(ctx)).messages;
  const user = content => ({role:'user',content,timestamp:1});
  const result = id => ({role:'toolResult',toolCallId:id,toolName:'read',content:[{type:'text',text:id}],isError:false,timestamp:1});
  const call = fauxAssistantMessage(['a','b'].map(id=>fauxToolCall('read',{}, {id})),{stopReason:'toolUse',timestamp:1});
  const left = user('left'), same = user('same'), right = user('right');
  const ra = result('a'), rb = result('b'), tail = user('unexported later input');
  const a = await put(left,same), b = await put(call), c = await put(ra), d = await put(rb), e = await put(same,right);
  const suffix = await put(tail);  // cannot be swallowed by an edit to the older exported prefix
  const originals = structuredClone([a,b,c,d,e,suffix]);
  const eq = async (conv,at,msgs) => assert.deepEqual((await conv.context(ctx,at===undefined?{}:{at})).messages,[...base,...msgs]);
  const raw = [left,same,call,ra,rb,same,right,tail]; await eq(root,suffix.id,raw);
  // This fixture tests native representation, not import authorization. Refs are minted per export.
  const ref = (entry,slot) => [entry.id,slot];
  const span = async (conv,at,entries,order,keepAfter=[]) => {
    const view = await conv.context(ctx,{at});
    const slots = new Map(view.entries.map((v,i)=>[v.id,view.contributions[i]]));
    const resolve = item => {
      if(!Array.isArray(item)) return item; // explicit new user message
      const [id,slot] = item; assert(entries.some(e=>e.id===id));
      const msg = slots.get(id)?.[slot]; assert(msg); return msg;
    };
    const messages = order.map(resolve), after = keepAfter.map(resolve);
    return append(conv,{kind:'placement.edit',edits:entries.map(({id},i)=>i===0?{target:id,action:'replace',messages}:i===entries.length-1 && after.length?{target:id,action:'replace',messages:after}:{target:id,action:'omit'}),data:{from:at,order,keepAfter}});
  };
  // Move a complete multi-call round before the left duplicate; edit ONLY the later duplicate.
  const inserted = user('inserted'), changed = user('later duplicate revised');
  const first = await span(root,suffix.id,[a,b,c,d,e],[ref(a,0),ref(b,0),ref(c,0),ref(d,0),ref(e,0),inserted,ref(a,1)],[ref(e,1)]);
  const moved = [left,call,ra,rb,same,inserted,same,right,tail];
  await eq(root,first.id,moved);
  // Fresh refs now address the anchor's effective slots. Original e retains the untouched right sibling.
  const post = await root.context(ctx,{at:first.id});
  assert.deepEqual(post.contributions[post.entries.findIndex(v=>v.id===e.id)],[right]);
  const second = await span(root,first.id,[a],[ref(a,0),ref(a,1),ref(a,2),ref(a,3),changed,ref(a,5),ref(a,6)]);
  await eq(root,second.id,[left,call,ra,rb,changed,inserted,same,right,tail]);
  const child = await fork(root,first.id); await eq(child,undefined,moved);
  const childMsg = user('first duplicate revised in fork');
  const childEdit = await span(child,first.id,[a],[ref(a,0),ref(a,1),ref(a,2),ref(a,3),ref(a,4),ref(a,5),childMsg]);
  await eq(child,childEdit.id,[left,call,ra,rb,same,inserted,childMsg,right,tail]);
  await eq(root,undefined,[left,call,ra,rb,changed,inserted,same,right,tail]); await eq(root,suffix.id,raw);
  for(const conv of [root,child]) {
    const records = (await conv.entries({order:'ascending'},100,undefined,ctx)).items;
    for(const original of originals) assert.deepEqual(records.find(v=>v.id===original.id),original);
  }
  // Minimal counterexample on a disposable branch. V1 accepts swapping just the two results.
  const edge = await fork(root,d.id);
  const exported = {version:1,exportId:'fixture',baseRevision:0,messages:[call,ra,rb]};
  assert.deepEqual(validateEdit({...exported,messages:[call,rb,ra]},exported),[call,rb,ra]);
  const swapped = await span(edge,d.id,[b,c,d],[ref(b,0),ref(d,0),ref(c,0)]);
  const view = await edge.context(ctx,{at:swapped.id});
  assert.deepEqual(view.contributions[view.entries.findIndex(v=>v.id===b.id)],[call,rb,ra]);
  await eq(edge,swapped.id,[left,same,call,ra,rb]); // Pi canonicalizes the pair back to call order
  assert.equal(faux.state.callCount,0);
  console.log(JSON.stringify({pass:true,node:process.version,fixture:{first:first.id,second:second.id,childEdit:childEdit.id},counterexample:{requested:['b','a'],rendered:view.messages.filter(v=>v.role==='toolResult').map(v=>v.toolCallId)},providerCalls:faux.state.callCount}));
} finally {try {await h?.close(ctx);} finally {await rm(dir,{recursive:true,force:true});}}
