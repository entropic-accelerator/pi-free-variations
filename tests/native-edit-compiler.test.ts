import { afterEach, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, MemoryStorage, type ContextEdit, type Conversation, type EntryId } from '@earendil-works/pi-durable';
import { exportNativeContext } from '../src/freehand/native-edit-compiler.js';

// Passive native commits only: do not start a scheduler or a provider.
const open: Harness[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close(ctx))); });
const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });
const result = (id: string) => ({ role: 'toolResult' as const, toolCallId: id, toolName: 'read',
  content: [{ type: 'text' as const, text: id }], isError: false, timestamp: 1 });
const rows = async (c: Conversation) => (await c.entries({ order: 'ascending' }, 100, undefined, ctx)).items;
const messages = async (c: Conversation, at?: EntryId) => (await c.context(ctx, at === undefined ? {} : { at })).messages;
const seed = (c: Conversation, kind: string, ...model: Message[]) => c.commit(tx => tx.appendEntry(c.id, {kind, model}), ctx);
const apply = (c: Conversation, edits: readonly ContextEdit[]) => c.commit(tx => tx.appendEntry(c.id, { kind: 'test.compiled', edits }), ctx);
const snapshot = async (c: Conversation, at: EntryId, baseRevision = 0) => exportNativeContext(await c.context(ctx, { at }), {
  conversationId: c.id, baseEntry: at, baseRevision, exportId: `export-${c.id}-${at}-${baseRevision}`,
});

async function fixture() {
  const models = createModels();
  const faux = fauxProvider(); models.setProvider(faux.provider);
  const h = await Harness.open(new MemoryStorage(), {models, registry: createRegistry()}, ctx); open.push(h);
  const root = await h.root(ctx, { agent: {model: {provider: 'faux', modelId: 'faux-1'}} });
  if (!(await messages(root)).some(m => m.role === 'system')) {
    await seed(root, 'pi.system', { role: 'system', content: 'Host-owned', timestamp: 0 });
  }
  const baseline = await messages(root);
  const left = user('left sibling'), same = user('duplicate'), right = user('right sibling');
  // Independent slots with identical timestamp, message text and metadata.
  const a = await seed(root, 'pi.user', left, same);
  const call = fauxAssistantMessage([
    { type: 'text', text: 'protected', textSignature: 'sig' },
    ...['a', 'b'].map(id => fauxToolCall('read', { key: id }, { id })),
  ], { timestamp: 1, stopReason: 'toolUse' });
  await seed(root, 'pi.assistant', call);
  const ra = result('a'), rb = result('b');
  await seed(root, 'pi.tool-result', ra); await seed(root, 'pi.tool-result', rb);
  const b = await seed(root, 'pi.user', same, right);
  const out = await snapshot(root, b.id);
  expect(out.file.items.map(x => x.message)).toEqual([left, same, call, ra, rb, same, right]);
  expect(out.file.items[1]!.ref).not.toBe(out.file.items[5]!.ref);
  return { root, baseline, a, b, left, same, right, call, ra, rb, out, faux };
}

it('prunes a complete round, inserts an in-place summary and re-edits the accepted view without reviving prior content', async () => {
  const {root, baseline, a, b, left, same, right, out, faux} = await fixture();
  const initial = await messages(root, b.id);
  // Edits cover only the earlier exported prefix, not the later tool/input suffix.
  const suffix = user('newer, never exported'); await seed(root, 'pi.user', suffix);
  const originals = structuredClone(await rows(root));
  const file = out.file, item = file.items;
  const summary = user('summary'), updated = user('right-hand duplicate edited');
  const edits = out.compile({...file, items: [item[0], item[1], {ref: null, message: summary}, {...item[5], message: updated}, item[6]]});
  const first = await apply(root, edits);
  expect(await messages(root)).toEqual([...baseline, left, same, summary, updated, right, suffix]);
  expect(await messages(root, b.id)).toEqual(initial);
  // First duplicate is still in its native entry; replacing its twin cannot target it by value.
  const view = await root.context(ctx); expect(view.contributions[view.entries.findIndex(e => e.id === a.id)]).toContainEqual(same);
  const again = await snapshot(root, first.id, 1), revised = user('shorter summary');
  await apply(root, again.compile({...again.file, items: again.file.items.map((v,i) => i === 2 ? {...v, message: revised} : v)}));
  expect(await messages(root)).toEqual([...baseline, left, same, revised, updated, right, suffix]);
  for (const original of originals) expect((await rows(root)).find(e => e.id === original.id)).toEqual(original);
  expect(faux.state.callCount).toBe(0);
});

it('moves a complete two-call round, inserts between duplicates, then re-edits independently on a fork', async () => {
  const {root, baseline, b, left, same, right, call, ra, rb, out, faux} = await fixture();
  const originals = structuredClone(await rows(root));
  const inserted = user('inserted'), file = out.file, item = file.items;
  const first = await apply(root, out.compile({...file, items: [item[0], item[2], item[3], item[4], item[5], {ref:null, message:inserted}, item[1], item[6]]}));
  const moved = [...baseline, left, call, ra, rb, same, inserted, same, right];
  expect(await messages(root, first.id)).toEqual(moved);
  expect(await messages(root, b.id)).toEqual([...baseline, left, same, call, ra, rb, same, right]);
  const child = await root.fork(first.id, { ownership:{kind:'ownerless'} }, ctx);
  const childExport = await snapshot(child, first.id, 1);
  const shorter = {...rb, content:[{type:'text' as const, text:'child-only tool result'}]};
  await apply(child, childExport.compile({...childExport.file,
    items: childExport.file.items.map((v,i) => i === 3 ? {...v,message: shorter} : v)}));
  expect(await messages(child)).toEqual([...baseline, left, call, ra, shorter, same, inserted, same, right]);
  expect(await messages(root)).toEqual(moved);
  for (const c of [root, child]) {
    const now = await rows(c); for (const original of originals) expect(now.find(e => e.id === original.id)).toEqual(original);
  }
  expect(faux.state.callCount).toBe(0);
});

it('rejects invalid files before a native commit, leaving the last accepted context and raw history intact', async () => {
  const {root, b, call, out, faux} = await fixture();
  const {file} = out, items = file.items;
  const alternate = await snapshot(root,b.id,1);
  const original = structuredClone(await rows(root)), accepted = await messages(root);
  const cases: Record<string, unknown> = {
    staleHeader: {...file,baseRevision: file.baseRevision + 1},
    staleRef: {...file,items:[{...items[0], ref:alternate.file.items[0]!.ref}, ...items.slice(1)]},
    forgedRef: {...file,items:[{...items[0], ref:'not-a-issued-slot'}, ...items.slice(1)]},
    duplicatedRef: {...file,items:[items[0], ...items]},
    unreferencedAssistant: {...file,items: items.map((v,i) => i === 2 ? {...v,ref:null} : v)},
    protectedSignature: {...file,items: items.map((v,i) => i === 2 ? {...v,message:{...call, content:[{type:'text',text:'modified',textSignature:'sig'}, ...call.content.slice(1)]}} : v)},
    alteredCall: {...file,items: items.map((v,i) => i === 2 ? {...v,message:{...call, content:call.content.map(p => p.type === 'toolCall' ? {...p,arguments:{changed:true}} : p)}} : v)},
    orphan: {...file,items: items.filter((_,i) => i !== 2)},
    missingResult: {...file,items: items.filter((_,i) => i !== 3)},
    parallelResultsOnlySwap: {...file,items:[...items.slice(0,3),items[4],items[3],...items.slice(5)]},
  };
  for (const [label,value] of Object.entries(cases)) {
    await expect((async () => apply(root,out.compile(value)))(),label).rejects.toThrow(/\S/);
  }
  expect(await rows(root)).toEqual(original);
  expect(await messages(root)).toEqual(accepted);
  expect(faux.state.callCount).toBe(0);
});

it('maps Pi-ordered parallel results to actual slots and never exports a synthetic missing result', async () => {
  const {root, faux} = await fixture();
  const call = fauxAssistantMessage(['x','y'].map(id => fauxToolCall('read', {}, {id})), {stopReason:'toolUse', timestamp:2});
  await seed(root, 'pi.assistant', call);
  const y = await seed(root, 'pi.tool-result', result('y'));
  const partial = await snapshot(root, y.id), raw = structuredClone(await rows(root));
  const native = await messages(root), synthetic = native.at(-2)!;
  expect(synthetic).toMatchObject({ role: 'toolResult', toolCallId: 'x', details:{reason:'missing_result'} });
  expect(partial.file.items.slice(-2).map(i => i.message)).toEqual([call, result('y')]);
  expect(partial.compile(partial.file)).toEqual([]);
  const items = partial.file.items;
  for (const forged of [
    [...items.slice(0, -1), {ref:null, message:synthetic}, items.at(-1)!],
    [...items.slice(0, -1), {...items.at(-1)!, message:synthetic}],
    items.slice(0, -1), // a real result cannot become synthetic by deleting it alone
  ]) expect(() => partial.compile({...partial.file, items:forged})).toThrow();
  expect(await rows(root)).toEqual(raw);
  // Edit a real result on a partial-round fork; no synthesized output is stored.
  const fork = await root.fork(y.id, {ownership:{kind:'ownerless'}},ctx);
  const onFork = await snapshot(fork,y.id), revised = {...result('y'),content:[{type:'text' as const,text:'partial update'}]};
  const editsOnFork = onFork.compile({...onFork.file, items:[...onFork.file.items.slice(0,-1),{...onFork.file.items.at(-1)!,message:revised}]});
  expect(editsOnFork).toEqual([{target:y.id,action:'replace',messages:[revised]}]);
  await apply(fork,editsOnFork);
  expect(await messages(fork)).toEqual([...native.slice(0,-1),revised]);
  expect(await messages(root)).toEqual(native);
  const x = await seed(root, 'pi.tool-result', result('x'));
  const base = await snapshot(root, x.id);
  const original = await messages(root);
  expect(base.file.items.slice(-2).map(v => v.message)).toEqual([result('x'),result('y')]);
  expect(base.compile(base.file)).toEqual([]);
  // Issue the edit using model order, not raw entry order. Mutating the file cannot mutate the trusted snapshot.
  const changed = {...result('y'), content:[{type:'text' as const, text:'updated y'}]};
  base.file.items.at(-1)!.message = changed;
  const edits = base.compile(base.file);
  expect(edits.map(e => e.target)).toEqual([y.id]);
  await apply(root,edits);
  expect(await messages(root)).toEqual([...original.slice(0,-1),changed]);
  expect(await messages(root,x.id)).toEqual(original);
  expect(faux.state.callCount).toBe(0);
});

it('keeps positional system entries host-owned and compiles independent edits on either side', async () => {
  const {root, right, b} = await fixture();
  const sys = {role:'system' as const, content:'', timestamp:4, sections:{instructions:'new instructions'}};
  const change = await seed(root, 'pi.system', sys);
  const next = user('new input'); const end = await seed(root, 'pi.user', next);
  const before = await messages(root); const original = structuredClone(await rows(root));
  const out = await snapshot(root,end.id), {file} = out;
  expect(file.items.some(i => (i.message as Message).role === 'system')).toBe(false);
  const items = file.items, leftOfSystem = items.at(-2)!, rightOfSystem = items.at(-1)!;
  expect(leftOfSystem.message).toEqual(right);
  expect(() => out.compile({...file,items:[...items.slice(0,-2),rightOfSystem,leftOfSystem]})).toThrow(/boundary/);
  expect(() => out.compile({...file,items:[...items,{ref:null,message:sys}]})).toThrow(/system/);
  const revisedBefore = user('before instructions'), revisedAfter = user('after instructions');
  const edits = out.compile({...file, items:[...items.slice(0,-2),{...leftOfSystem,message:revisedBefore},{...rightOfSystem,message:revisedAfter}]});
  expect(edits.map(e => e.target)).toEqual([b.id,end.id]);
  await apply(root,edits);
  expect(await messages(root)).toEqual([...before.slice(0,-3),revisedBefore,sys,revisedAfter]);
  expect(await messages(root, change.id)).toEqual(before.slice(0,-1));
  expect((await rows(root)).slice(0,original.length)).toEqual(original);
});

it.each(['pi.reset','pi.compaction'])('allows the %s head’s user content to be revised without rewriting the marker or retained suffix', async kind => {
  const {root,b} = await fixture();
  const prehead = await messages(root), summary = user('handoff/summary');
  const marker = await root.commit(tx=>tx.appendEntry(root.id,{kind,head:kind==='pi.reset'?'self':b.id,model:[summary]}),ctx);
  const next = user('post-head'); const end = await seed(root, 'pi.user', next);
  const child = await root.fork(end.id,{ownership:{kind:'ownerless'}},ctx);
  const old = await messages(root), out = await snapshot(child,end.id);
  expect(old[0]).toEqual(summary);
  const {file} = out; expect(file.items[0]!.message).toEqual(summary);
  const updated = user('edited handoff/summary');
  const edits = out.compile({...file,items:[{...file.items[0]!,message:updated},...file.items.slice(1)]});
  expect(edits).toEqual([{target:marker.id,action:'replace',messages:[updated]}]);
  expect(() => out.compile({...file,items:[...file.items.slice(1),file.items[0]]})).toThrow(/boundary/);
  const receipt = await apply(child,edits);
  expect((await child.context(ctx)).head).toEqual(marker);
  expect(await messages(child)).toEqual([updated,...old.slice(1)]);
  expect(await messages(child,end.id)).toEqual(old); expect(await messages(root)).toEqual(old);
  expect(await messages(child,b.id)).toEqual(prehead);
  const fresh = await snapshot(child,receipt.id,1); expect(fresh.file.items[0]!.message).toEqual(updated);
  expect((await rows(child)).find(e=>e.id===marker.id)).toEqual(marker);
});
