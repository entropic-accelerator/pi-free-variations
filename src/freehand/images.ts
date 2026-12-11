import type { Model, Api, ImageContent } from '@earendil-works/pi-ai';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { fitImage } from '@earendil-works/pi-durable/images/fit';
import { imageLimits } from '@earendil-works/pi-durable/tools';
import { canonical, jsonCopy } from './json.js';
import { EditValidationError, type HistoryMessage } from './context-format.js';

let processor: ReturnType<typeof createNodePhotonImages> | undefined;
/** Inline bytes only: never fetch URLs or read model-supplied paths during context preparation. */
export async function normalizeNewImages(messages: HistoryMessage[], previous: HistoryMessage[], model: Model<Api> | undefined): Promise<HistoryMessage[]> {
  const existing = new Set(previous.flatMap((m) => typeof m.content === 'string' ? [] : m.content.filter((p) => p.type === 'image').map(canonical)));
  const result = jsonCopy(messages);
  for (const message of result) {
    if (message.role !== 'user' || typeof message.content === 'string') continue;
    const content = [];
    for (const part of message.content) {
      if (part.type !== 'image' || existing.has(canonical(part))) { content.push(part); continue; }
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'].includes(part.mimeType)) throw new EditValidationError('new images require a supported image MIME type');
      if (!model?.input.includes('image')) throw new EditValidationError('the selected model does not accept images');
      if (!part.data || part.data.length > 8 * 1024 * 1024 || (part.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(part.data))) {
        throw new EditValidationError('new images require canonical base64, at most 8 MiB encoded, not paths or URLs');
      }
      const bytes = Buffer.from(part.data, 'base64');
      if (bytes.toString('base64') !== part.data) throw new EditValidationError('noncanonical image base64');
      processor ??= createNodePhotonImages();
      const fitted = await fitImage(new Uint8Array(bytes), part.mimeType, imageLimits(model), await processor);
      if (fitted.kind === 'omitted') throw new EditValidationError(`image rejected: ${fitted.note}`);
      content.push(fitted.image as ImageContent);
      for (const note of fitted.notes) content.push({ type: 'text' as const, text: `[image] ${note}` });
    }
    message.content = content;
  }
  return result;
}
