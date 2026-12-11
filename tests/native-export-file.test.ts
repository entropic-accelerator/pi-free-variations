import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { byteHash, nativeFilePath, publishNativeFile } from '../src/freehand/native-export-file.js';

const roots: string[] = [];
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'native-export-')); roots.push(root); return root; }
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

it('publishes once per branch, replaces only allowed bytes and skips an already installed intent', async () => {
  const root = await fixture(), file = nativeFilePath(root, 1);
  await publishNativeFile(root, 1, 'base', []);
  await publishNativeFile(root, 2, 'other', []);
  const candidate = Buffer.from([0xf0, 0xff, 0]);
  await writeFile(file, candidate);
  await publishNativeFile(root, 1, 'accepted', [byteHash('base'), byteHash(candidate)]);
  const inode = (await stat(file)).ino;
  await publishNativeFile(root, 1, 'accepted', [], () => { throw new Error('unexpected rewrite'); });
  expect((await stat(file)).ino).toBe(inode);
  expect(await readFile(file, 'utf8')).toBe('accepted');
  expect(await readFile(nativeFilePath(root, 2), 'utf8')).toBe('other');
});

it.each(['before-rename','after-rename'] as const)('recovers interrupted publication %s', async point => {
  const root = await fixture(), path = nativeFilePath(root, 3);
  await publishNativeFile(root, 3, 'old', []);
  await expect(publishNativeFile(root, 3, 'new', [byteHash('old')], p => { if (p === point) throw new Error('interrupt'); }))
    .rejects.toThrow(/interrupt/);
  expect(await readFile(path, 'utf8')).toBe(point === 'after-rename' ? 'new' : 'old');
  await publishNativeFile(root, 3, 'new', [byteHash('old')]);
  expect(await readFile(path, 'utf8')).toBe('new');
});

it('preserves unexpected bytes including changes detected immediately before rename', async () => {
  const root = await fixture(), path = nativeFilePath(root, 1), unexpected = Buffer.from([0xff,0xff]);
  await publishNativeFile(root, 1, 'old', []);
  await expect(publishNativeFile(root, 1, 'new', [byteHash('old')], p => {
    if (p === 'before-rename') writeFileSync(path, unexpected);
  })).rejects.toThrow(/conflict/);
  await expect(publishNativeFile(root, 1, 'new', [byteHash('old')])).rejects.toThrow(/conflict/);
  expect(await readFile(path)).toEqual(unexpected);
});

it('does not follow branch symlinks or accept nonnumeric path components', async () => {
  const root = await fixture(); await publishNativeFile(root, 1, 'parent', []);
  await symlink(join(root, 'sessions', '1'), join(root, 'sessions', '2'));
  await expect(publishNativeFile(root, 2, 'child', [byteHash('parent')])).rejects.toThrow(/directory/);
  expect(await readFile(nativeFilePath(root, 1), 'utf8')).toBe('parent');
  expect(() => nativeFilePath(root, NaN)).toThrow(/ID/);
});
