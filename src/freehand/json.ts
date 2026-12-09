import { createHash } from 'node:crypto';

export const digest = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');
/** Object key order is not part of the editable message format. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
}
export const fingerprint = (value: unknown): string => digest(canonical(value));
export const jsonCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
