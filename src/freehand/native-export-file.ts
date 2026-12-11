/** Branch-local publication only; no profile registration or SQLite writes. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export function nativeFilePath(root: string, conversationId: number): string {
  if (!Number.isSafeInteger(conversationId) || conversationId < 1) throw new Error('Invalid native conversation ID');
  return join(root, 'sessions', String(conversationId), 'context.json');
}

export function byteHash(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function ensureDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
  if (!(await lstat(path)).isDirectory()) throw new Error(`Not a native export directory: ${path}`);
}

async function currentHash(path: string): Promise<string | undefined> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error; }
  try {
    if (!(await file.stat()).isFile()) throw new Error(`Not a regular native export file: ${path}`);
    return byteHash(await file.readFile());
  } finally { await file.close(); }
}

/** Assumes a trusted existing session root, the host's exclusive writer lock and a quiescent
 * editor/tool. rename is atomic, NOT a compare-and-swap against concurrently writing shells.
 * A process kill can leave an unreferenced .tmp file; retries never consume it. Process crash
 * recovery is supported, not power-loss durability. Unexpected bytes remain at the original
 * path for manual recovery; the caller must not acknowledge a failed publication. */
export async function publishNativeFile(root: string, conversationId: number, intended: string,
  replaceableHashes: readonly string[], checkpoint?: (point: 'before-rename' | 'after-rename') => void): Promise<void> {
  const path = nativeFilePath(root, conversationId), dir = dirname(path), target = byteHash(intended);
  await ensureDirectory(dirname(dir));
  await ensureDirectory(dir);
  const isInstalled = async () => {
    const current = await currentHash(path);
    if (current === target) return true;
    if (current !== undefined && !replaceableHashes.includes(current)) {
      throw new Error(`Native export conflict: unexpected bytes preserved at ${path}`);
    }
    return false;
  };
  if (await isInstalled()) return;
  const tmp = join(dir, `.context-${randomUUID()}.tmp`);
  const file = await open(tmp, 'wx', 0o600);
  try {
    try { await file.writeFile(intended); await file.sync(); } finally { await file.close(); }
    checkpoint?.('before-rename');
    if (await isInstalled()) return;
    await rename(tmp, path);
    checkpoint?.('after-rename');
  } finally { await unlink(tmp).catch(error => { if (!hasCode(error, 'ENOENT')) throw error; }); }
}

/** Preserve rejected bytes before publishing a clean branch export. A temp + no-clobber
 * link is restartable even if killed during the write. The private directory is host-owned. */
export async function archiveRejectedFile(path: string, bytes: Buffer): Promise<void> {
  const dir = join(dirname(path), 'rejected');
  await ensureDirectory(dir);
  const digest = byteHash(bytes), dest = join(dir, digest);
  const tmp = join(dir, `.reject-${randomUUID()}.tmp`);
  const f = await open(tmp, 'wx', 0o600);
  try {
    try { await f.writeFile(bytes); await f.sync(); } finally { await f.close(); }
    try { await link(tmp, dest); } catch (err) {
      if (!hasCode(err, 'EEXIST') || (await currentHash(dest)) !== digest) throw err;
    }
  } finally { await unlink(tmp).catch(e => { if (!hasCode(e, 'ENOENT')) throw e; }); }
}
