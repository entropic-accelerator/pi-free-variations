// Passive SQLite fixture. A real, uncatchable SIGKILL prevents writer cleanup.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';

const [directory, killAt, writerModule] = process.argv.slice(2);
const { NativeEditWriter } = await import(pathToFileURL(writerModule).href);
const models = createModels(); models.setProvider(fauxProvider().provider);
const h = await Harness.open(await openNodeSqliteStorage(join(directory, 'session.sqlite')), { models, registry:createRegistry() }, ctx);
const root = await h.root(ctx, { agent: { model:{provider:'faux',modelId:'faux-1'} } });
await root.commit(tx => tx.appendEntry(root.id, {kind:'pi.user',model:[{role:'user',content:'original',timestamp:1}]}), ctx);
let armed = false;
const writer = new NativeEditWriter(directory, root, point => {
  if (armed && point === killAt) process.kill(process.pid, 'SIGKILL');
});
await writer.initialize(ctx);
const data = JSON.parse(await readFile(writer.path, 'utf8'));
const originalEntries = (await root.entries({order:'ascending'}, 100, undefined, ctx)).items;
await writeFile(join(directory,'fixture.json'), JSON.stringify({originalEntries,baseRevision:data.baseRevision,exportId:data.exportId}));
const item = data.items.find(i => i.message.content === 'original');
if (!item) throw Error('missing seeded user message');
item.message.content = 'accepted';
await writeFile(writer.path, JSON.stringify(data));
armed = true;
await writer.apply(ctx, {operationId:'crash-test',suffix:[]});
throw Error(`Expected SIGKILL at ${killAt}`);
