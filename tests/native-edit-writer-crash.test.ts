import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, type EntryRecord } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { NativeEditWriter } from '../src/freehand/native-edit-writer.js';

// Separate compiled directory: parallel crash suites must not overwrite each other's modules.
let build: string;
beforeAll(async () => {
  build = await mkdtemp(join(process.cwd(),'.native-writer-crash-build-'));
  execFileSync(process.execPath,['node_modules/typescript/bin/tsc','-p','tsconfig.build.json','--outDir',build],{timeout:45_000});
}, 60_000);
afterAll(async () => { if (build) await rm(build,{recursive:true,force:true}); });

const cases = ['before-commit','after-commit','before-rename','after-rename','before-ack','after-ack','conflict'] as const;
it.each(cases)('reopens SQLite after SIGKILL (%s) and recovers exactly once', async scenario => {
  const directory = await mkdtemp(join(tmpdir(),'native-writer-kill-'));
  let h: Harness | undefined;
  try {
    const point = scenario === 'conflict' ? 'after-commit' : scenario;
    const child = spawnSync(process.execPath,['tests/fixtures/native-edit-writer-crash.mjs',directory,point,join(build,'freehand/native-edit-writer.js')],{timeout:15_000,encoding:'utf8'});
    if (child.error) throw child.error;
    expect({code:child.status,signal:child.signal},child.stderr).toEqual({code:null,signal:'SIGKILL'});
    const {originalEntries,baseRevision,exportId} = JSON.parse(await readFile(join(directory,'fixture.json'),'utf8')) as {originalEntries:EntryRecord[];baseRevision:number;exportId:string};
    const models = createModels(); const faux = fauxProvider(); models.setProvider(faux.provider);
    h = await Harness.open(await openNodeSqliteStorage(join(directory,'session.sqlite')),{models,registry:createRegistry()},ctx);
    const root = await h.root(ctx);
    const writer = new NativeEditWriter(directory,root);
    const rows = async () => (await root.entries({order:'ascending'},100,undefined,ctx)).items;
    const extras = (now: readonly EntryRecord[]) => now.slice(originalEntries.length).filter(e => e.kind === 'pi-freehand.native-edit');
    const currentUserText = async () => (await root.context(ctx)).messages.flatMap(m => m.role === 'user' ? [m.content] : []);
    // Before any replay the native edit and its receipt are either both present or both absent.
    expect(extras(await rows())).toHaveLength(point === 'before-commit' ? 0 : 1);
    expect(await currentUserText()).toEqual([point === 'before-commit' ? 'original' : 'accepted']);
    const fileAtCrash = JSON.parse(await readFile(writer.path,'utf8'));
    // Database commit and file replacement are distinct durability boundaries. The candidate
    // and the installed export contain the same new text, but only the latter has fresh refs.
    if (point === 'before-commit' || point === 'after-commit' || point === 'before-rename') {
      expect(fileAtCrash.exportId).toBe(exportId);
      expect(fileAtCrash.baseRevision).toBe(baseRevision);
    } else {
      expect(fileAtCrash.exportId).not.toBe(exportId);
      expect(fileAtCrash.baseRevision).toBeGreaterThan(baseRevision);
    }
    if (scenario === 'conflict') {
      // Another editor changed the file during the crash window. Never replace unknown bytes.
      const conflict = Buffer.from([0,255,13,10,17]);
      await writeFile(writer.path,conflict);
      await expect(writer.recover(ctx)).rejects.toThrow();
      expect(await readFile(writer.path)).toEqual(conflict);
      expect(extras(await rows())).toHaveLength(1);
      // Operator has copied the conflict and removed it; finish the pending publication.
      await rm(writer.path);
    }
    // No fresh initialize/admission: replay the very same logical operation.
    await writer.apply(ctx,{operationId:'crash-test',suffix:[]});
    const after = await rows(); const committedFile = await readFile(writer.path,'utf8');
    expect(extras(after)).toHaveLength(1);
    expect(after.slice(0,originalEntries.length)).toEqual(originalEntries);
    expect(await currentUserText()).toEqual(['accepted']);
    const exported = JSON.parse(committedFile);
    expect(exported.baseRevision).toBeGreaterThan(baseRevision);
    expect(exported.exportId).not.toBe(exportId);
    expect(exported.items.map((i:{message:{content:unknown}}) => i.message.content)).toEqual(['accepted']);
    await writer.recover(ctx);
    await writer.apply(ctx,{operationId:'crash-test',suffix:[]});
    expect(await rows()).toEqual(after);
    expect(await readFile(writer.path,'utf8')).toBe(committedFile);
    expect(faux.state.callCount).toBe(0);
  } finally { try { await h?.close(ctx); } finally { await rm(directory,{recursive:true,force:true}); } }
}, 30_000);
