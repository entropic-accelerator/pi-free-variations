import { afterEach, beforeEach, expect, it } from 'vitest';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, withCancel } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { ConversationTranscript, createRegistry, Harness, ROOT_CONVERSATION_ID as root } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeHost } from '../src/native-host.js';
import { runNativeCli } from '../src/native-cli.js';

// Use two disposable SQLite files with the same initial root/config, never the same live DB.
// Raw API writes are fixture setup, NOT a claim that NativeHost exposes passive append.
let dir, preview, stock, oracle, ids;
const user = content => ({role:'user', content, timestamp:1});
const ownerless = {ownership:{kind:'ownerless'}};
const raw = async db => Harness.open(await openNodeSqliteStorage(db), {registry:createRegistry(), models:createModels()}, ctx);
const fork = async (h,c,at) => (await (await h.conversation(c,ctx)).fork(at,ownerless,ctx)).id;
const seed = async h => {
  const c = await h.conversation(root,ctx);
  return c.commit(async tx => {
    const add = draft => tx.appendEntry(root,draft);
    const a = await add({kind:'pi.user',model:[user('long'),user('sibling')]});
    // Cross the host's internal page size (128), including at a fork-owned read.
    for (let n=0;n<133;n++) await add({kind:'fixture.note',data:{n}});
    const before = await add({kind:'pi.user',model:[user('prune me')]});
    const edit = await add({kind:'fixture.edit',edits:[{action:'replace',target:a.id,messages:[user('short'),user('sibling')]},{action:'omit',target:before.id}]});
    const later = await add({kind:'pi.user',model:[user('parent only')]});
    return {a:a.id,before:before.id,edit:edit.id,later:later.id};
  },ctx);
};
const append = async (h,id,contents) => {
  const c=await h.conversation(id,ctx);
  return c.commit(async tx=>{const rows=[]; for(const text of contents) rows.push(await tx.appendEntry(id,{kind:'pi.user',model:[user(text)]})); return rows;},ctx);
};
async function hostDo(readOnly,fn){
  const host=await NativeHost.open(preview,{readOnly});
  try{return await fn(host);}finally{await host.close();}
}
async function pageAll(c,query={},limit=13){
  const rows=[];let cursor;
  do{const p=await c.entries(query,limit,cursor,ctx); rows.push(...p.items); cursor=p.next;}while(cursor!==undefined);
  return rows;
}
beforeEach(async()=>{
  dir=await mkdtemp(join(tmpdir(),'parity-reads-'));preview=join(dir,'preview');stock=join(dir,'stock.sqlite');
  const h=await NativeHost.open(preview,{create:{workspace:dir,model:'openai/gpt-6-sol',baseUrl:'http://127.0.0.1:9/v1'}});await h.close();
  // Copy only AFTER the host closes and SQLite checkpoints the new database.
  const db=join(preview,'native.sqlite');await cp(db,stock);
  oracle=await raw(stock);
  const setup=await raw(db);
  try{ids=await seed(oracle);expect(await seed(setup)).toEqual(ids);}finally{await setup.close(ctx);}
});
afterEach(async()=>{try{await oracle?.close(ctx);}finally{await rm(dir,{force:true,recursive:true});}});

it('matches stock historical views, bounded entry pages and visible ancestor forks',async()=>{
  const c=await oracle.conversation(root,ctx);
  const ascending=await pageAll(c,{order:'ascending'});
  expect(ascending).toHaveLength(137);
  const descending=await pageAll(c,{});
  expect(descending).toEqual([...ascending].reverse()); // stock's default order
  const so=await fork(oracle,root,ids.edit);
  const po=await hostDo(false,async h=>(await h.fork(root,ids.edit)).conversationId);
  const sc=await oracle.conversation(so,ctx);
  const [stockChildOwn]=await append(oracle,so,['child only']);
  const setup=await raw(join(preview,'native.sqlite'));let previewChildOwn;
  try{[previewChildOwn]=await append(setup,po,['child only']);}finally{await setup.close(ctx);}
  const sg=await fork(oracle,so,ids.before);
  const pg=await hostDo(false,async h=>(await h.fork(po,ids.before)).conversationId);
  await hostDo(true,async h=>{
    const hostRows=(await h.transcript(root)).entries;
    expect(hostRows).toEqual(ascending);
    // Explicit upper bound and native inclusive range, even when it falls inside a host page.
    expect((await h.transcript(root,ids.before)).entries).toEqual(await pageAll(c,{maxEntryId:ids.before,order:'ascending'}));
    expect((await h.transcript(po,ids.edit)).entries).toEqual(await pageAll(sc,{maxEntryId:ids.edit,order:'ascending'}));
    expect((await h.transcript(po)).entries.at(-1)).toEqual(previewChildOwn);
    expect((await h.transcript(po)).entries.slice(0,-1)).toEqual((await pageAll(sc,{order:'ascending'})).slice(0,-1));
    const grand=await oracle.conversation(sg,ctx);
    expect((await h.transcript(pg)).entries).toEqual(await pageAll(grand,{order:'ascending'}));
    for (const [native,hostId,point,expected] of [
      [c,root,ids.before,['long','sibling','prune me']], [c,root,ids.edit,['short','sibling']],
      [sc,po,ids.before,['long','sibling','prune me']], [sc,po,undefined,['short','sibling','child only']],
      [grand,pg,undefined,['long','sibling','prune me']], [c,root,undefined,['short','sibling','parent only']],
    ]){
      const stockView=await native.context(ctx,point===undefined?{}:{at:point});
      expect(stockView.messages).toEqual(expected.map(user));
      expect(await h.context(hostId,point)).toEqual({conversationId:hostId,...stockView});
    }
    // Immutable raw model contribution survives even after replacement.
    expect(hostRows.find(x=>x.id===ids.a)?.model).toEqual([user('long'),user('sibling')]);
    await expect(sc.context(ctx,{at:ids.later})).rejects.toThrow(/not visible/);
    await expect(h.context(po,ids.later)).rejects.toThrow(/not visible/);
    await expect(h.transcript(po,ids.later)).rejects.toThrow(/not visible/);
    await expect(grand.context(ctx,{at:stockChildOwn.id})).rejects.toThrow(/not visible/);
    await expect(h.context(pg,previewChildOwn.id)).rejects.toThrow(/not visible/);
  });
  await expect(fork(oracle,so,ids.later)).rejects.toThrow(/not visible/);
  await hostDo(false,h=>expect(h.fork(po,ids.later)).rejects.toThrow(/not visible/));
  // Numerical query bounds (unlike --at point selectors) need not be visible entries.
  // Include the later parent's range explicitly; paged reads must not leak it into the fork.
  const query = {minEntryId: ids.a, maxEntryId: stockChildOwn.id};
  const bounds = ['--min-entry',String(query.minEntryId),'--max-entry',String(query.maxEntryId)];
  const cliPage = (...args) => runNativeCli(['entries','--session',preview,'--conversation',String(po),'--limit','17',...bounds,...args]);
  const originalDB = await readFile(join(preview,'native.sqlite'));
  await hostDo(true, async h => {
    for (const order of ['descending','ascending']) {
      let cursor;
      const rows = [];
      do {
        // Omit `order` on resume: Pi's own continuation chooses the direction.
        const options = cursor === undefined ? {...query, order} : query;
        const stockPage = await sc.entries(options,17,cursor,ctx);
        const actual = await h.entries(po,options,17,cursor);
        expect(actual).toEqual(stockPage);
        expect(actual.items.length).toBeLessThanOrEqual(17);
        rows.push(...actual.items);
        cursor = actual.next;
      } while (cursor !== undefined);
      expect(rows).toEqual(await pageAll(sc,{...query,order}));
      expect(rows.map(x=>x.id)).not.toContain(ids.later);
    }
    // A same-ID bound on an ancestor-owned record is inclusive in both directions.
    expect((await h.entries(pg,{minEntryId:ids.before,maxEntryId:ids.before},1)).items)
      .toEqual([ascending.find(e=>e.id===ids.before)]);
  });
  const first = await cliPage('--order','ascending');
  expect(first).toEqual(await sc.entries({...query,order:'ascending'},17,undefined,ctx));
  expect(first.next).toBeDefined();
  const cursorArgs = ['--cursor',JSON.stringify(first.next)];
  expect(await cliPage(...cursorArgs)).toEqual(await sc.entries(query,17,first.next,ctx));
  await expect(cliPage(...cursorArgs,'--order','descending')).rejects.toThrow(/cursor/i);
  await expect(cliPage('--cursor','[]')).rejects.toThrow(/cursor/i);
  expect(await readFile(join(preview,'native.sqlite'))).toEqual(originalDB);
});

it('returns the native selected head and aligned raw/effective contributions through the CLI', async () => {
  // Compare equal deterministic raw entries, including a head marker with its own contribution.
  const add = async h => (await h.conversation(root,ctx)).commit(tx=>tx.appendEntry(root,{
    kind:'pi.reset', head:'self', model:[user('handoff')],
  }), ctx);
  const marker=await add(oracle);
  const setup=await raw(join(preview,'native.sqlite'));
  try {expect(await add(setup)).toEqual(marker);} finally {await setup.close(ctx);}
  const originalDB=await readFile(join(preview,'native.sqlite'));
  const c=await oracle.conversation(root,ctx);
  const cliContext = at => runNativeCli(['context','--session',preview,'--conversation',String(root),'--at',String(at)]);
  const atMarker=await cliContext(marker.id);
  expect(atMarker).toEqual({conversationId:root,...await c.context(ctx,{at:marker.id})});
  expect(atMarker.head).toEqual(marker);
  const atEdit=await cliContext(ids.edit);
  expect(atEdit).toEqual({conversationId:root,...await c.context(ctx,{at:ids.edit})});
  const idx=atEdit.entries.findIndex(e=>e.id===ids.a);
  expect(atEdit.entries[idx].model).toEqual([user('long'),user('sibling')]);
  expect(atEdit.contributions[idx]).toEqual([user('short'),user('sibling')]);
  expect(await readFile(join(preview,'native.sqlite'))).toEqual(originalDB);
});

it('compares fork watch windows, mounted docs, reconnect gap and paged backfill', async () => {
  const so = await fork(oracle, root, ids.edit),
    sc = await oracle.conversation(so, ctx);
  const po = await hostDo(false, async (h) => (await h.fork(root, ids.edit)).conversationId);
  const prefix = await pageAll(sc, { order: 'ascending' });
  const host = await NativeHost.open(preview);
  try {
    const shape = [];
    for (const stock of [true, false]) {
      const window = (w) => (stock ? sc.watch(ctx, w) : host.watch(po, w));
      const reset = async (x) =>
        stock ? (await sc.reset(x, ctx), await sc.waitForIdle(ctx)) : host.reset(po, x);
      const configure = (x) =>
        stock ? sc.configure({ instructions: x }, ctx) : host.configure(po, { instructions: x });
      const t = stock
        ? new ConversationTranscript((q, n, k) => sc.entries(q, n, undefined, k), { pageSize: 2 })
        : await host.transcriptRenderer(po, { pageSize: 2 });
      const watch = await window({ min: 2, max: 3 });
      try {
        expect(watch.value.entries).toEqual(prefix.slice(-2));
        expect(watch.value.before).toBe(prefix.at(-3).id);
        t.merge(watch.value);
        const frames = [];
        watch.start(async (frame) => {
          if (frame.kind === 'value') frames.push(frame.value);
        });
        await configure('watch instructions');
        await expect
          .poll(() => frames.some((f) => JSON.stringify(f.docs).includes('watch instructions')))
          .toBe(true);
        await reset('live1');
        await reset('live2');
        await expect.poll(() => frames.at(-1)?.entries.at(-1)?.model?.[0].content).toBe('live2');
        const live = frames.at(-1);
        expect(live.entries.map((x) => x.model[0].content)).toEqual(['live1', 'live2']);
        expect(live.before).toBe(ids.edit);
        t.merge(live);
        shape.push(Object.keys(live.docs).sort());
      } finally {
        await watch.stop();
      }
      for (const x of ['gap1', 'gap2', 'gap3', 'gap4', 'gap5']) await reset(x);
      const resumed = await window({ ...t.resume, min: 2, max: 3 });
      try {
        expect(resumed.value.entries.map((x) => x.model[0].content)).toEqual(['gap4', 'gap5']);
        let view = t.merge(resumed.value);
        expect(view.items.some((x) => x.kind === 'gap')).toBe(true);
        while (view.items.some((x) => x.kind === 'gap'))
          view = await t.fillGap(
            view.items.find((x) => x.kind === 'gap'),
            ctx,
          );
        while (view.items[0]?.kind === 'earlier') view = await t.loadEarlier(ctx);
        const rows = view.items.map((x) => x.entry);
        expect(rows.slice(0, prefix.length)).toEqual(prefix);
        expect(rows.slice(prefix.length).map((x) => x.model[0].content)).toEqual([
          'live1',
          'live2',
          'gap1',
          'gap2',
          'gap3',
          'gap4',
          'gap5',
        ]);
        expect(rows.some((x) => x.id === ids.later)).toBe(false);
      } finally {
        await resumed.stop();
      }
    }
    expect(shape[1]).toEqual(shape[0]);
  } finally {
    await host.close();
  }
  const args = ['--session', preview, '--conversation', String(po)];
  const files = [join(preview, 'native.sqlite'), join(preview, 'sessions', String(po), 'context.json')];
  const bytes = () => Promise.all(files.map((path) => readFile(path)));
  const before = await bytes();
  const v = await runNativeCli(['window', ...args, '--min', '2', '--max', '3']);
  expect(v.entries.map((x) => x.model[0].content)).toEqual(['gap4', 'gap5']);
  // `from` includes the bound. Past the tail an empty window still carries a resume point.
  const tail = v.entries.at(-1).id;
  const end = await runNativeCli(['window', ...args, '--from', String(tail)]);
  expect(end.entries).toEqual(v.entries.slice(-1));
  expect(await runNativeCli(['window', ...args, '--from', String(tail + 1)])).toMatchObject({
    entries: [],
    before: tail,
  });
  await expect(runNativeCli(['window', ...args, '--min', '2', '--max', '1'])).rejects.toThrow();
  await hostDo(true, (h) => expect(h.watch(po)).rejects.toThrow(/snapshot/));
  expect(await bytes()).toEqual(before);
});

it('keeps a snapshot fixed while a writer advances and releases a live watch on abort', async () => {
  const reader = await NativeHost.open(preview, { readOnly: true });
  try {
    const before = await reader.window(root, { min: 1 });
    await hostDo(false, async (writer) => {
      const { context, cancel } = withCancel(ctx);
      const live = await writer.watch(root, { min: 1 }, context);
      expect(live.value).toEqual(before);
      cancel();
      expect(await live.closed).toEqual({ kind: 'aborted' });
      await writer.reset(root, 'after snapshot');
    });
    expect(await reader.window(root, { min: 1 })).toEqual(before);
    await hostDo(true, async (fresh) =>
      expect((await fresh.window(root, { min: 1 })).entries[0].model[0].content).toBe('after snapshot'),
    );
  } finally {
    await reader.close();
  }
});
