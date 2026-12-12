/** Isolated v2 editing API. No storage writes, request hooks or profile registration. */
import type { ContextEdit, ContextView, ConversationId, EntryId } from '@earendil-works/pi-durable';
import type { Api, Message, Model, ToolCall } from '@earendil-works/pi-ai';
import { EditValidationError, validateHistoryMessage, validatePairs, type HistoryMessage } from './context-format.js';
import { normalizeNewImages } from './images.js';
import { canonical, fingerprint, jsonCopy } from './json.js';

type Binding = { conversationId: ConversationId; baseEntry: EntryId; baseRevision: number; exportId: string };
type Item = { ref: string | null; message: HistoryMessage };
type File = Binding & { version: 2; items: Item[] };
type Entry = { id: EntryId; zone: number; slots: Item[] };
type Slot = { entry: number; ordinal: number; message: HistoryMessage };
const fail = (message: string): never => { throw new EditValidationError(`native edit: ${message}`); };
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const editable = new Set(['pi.user', 'pi.assistant', 'pi.tool-result', 'pi-freehand.native-meter']);
function opaque(message: HistoryMessage) {
  return typeof message.content === 'string' ? [] : message.content.filter(p => p.type !== 'text' || Object.keys(p).length !== 2);
}
function validateOrder(messages: HistoryMessage[]) {
  validatePairs(messages);
  for (const [i, m] of messages.entries()) {
    if (m.role !== 'assistant') continue;
    const calls = m.content.filter(p => p.type === 'toolCall');
    for (const [j, call] of calls.entries()) {
      const result = messages[i + j + 1];
      if (result?.role !== 'toolResult' || result.toolCallId !== call.id) {
        fail('parallel tool results must follow call order; move the complete round instead');
      }
    }
  }
}

/** Bind an export to a trusted native read at its cutoff. The host issues a unique exportId,
 * retains/reconstructs this base, and must check branch, revision and suffix again at commit.
 * Never reconstruct the trusted binding or source view from the edited file. */
export function exportNativeContext(view: ContextView, binding: Binding) {
  const { conversationId, baseEntry, baseRevision, exportId } = binding;
  const header = { version: 2 as const, conversationId, baseEntry, baseRevision, exportId };
  if (!exportId || !Number.isSafeInteger(baseRevision) || baseRevision < 0 ||
      !view.entries.some(e => e.id === baseEntry) || view.entries.some(e => e.id > baseEntry)) {
    fail('invalid export binding or wrong native cutoff');
  }
  const entries: Entry[] = [], refs = new Map<string, Slot>();
  const orderedSlots: Item[] = [];
  const byMessage = new Map<Message, Item[]>();
  let zone = 0;
  const systems: Message[] = [];
  for (const [i, e] of view.entries.entries()) {
    const messages = view.contributions[i]!;
    if (e.kind === 'pi.system') {
      // The baseline may lead the rendered view; later section/tool changes are
      // positional. None of these messages or their declarations get file refs.
      if (messages.length > 1 || messages.some(m => m.role !== 'system')) fail('unsupported system contribution');
      systems.push(...messages); zone++; continue;
    }
    const head = e.head !== undefined;
    if (head) {
      // Pi presents the active head first (including compaction markers whose
      // own ID is newer than the retained suffix). Only its user handoff or
      // summary is editable, not the marker, selector or entry metadata.
      if (e.id !== view.head?.id || (e.kind !== 'pi.reset' && e.kind !== 'pi.compaction')) {
        if (messages.length) fail('unsupported model-bearing head');
        zone++; continue;
      }
      if (messages.some(m => m.role !== 'user')) fail('unsupported reset or compaction contribution');
      zone++;
    } else {
      if (!messages.length) continue;
      if (!editable.has(e.kind)) fail('unrecognized model-bearing entry; cannot issue editable references');
    }
    const entry = entries.length, slots: Item[] = [];
    for (const [slot, m] of messages.entries()) {
      if (m.role === 'system') throw new EditValidationError('native edit: system content is host-owned');
      const ref = fingerprint([header, e.conversationId, e.id, slot, m]);
      const message = jsonCopy(m);
      const item = { ref, message };
      refs.set(ref, { entry, ordinal: orderedSlots.length, message }); slots.push(item); orderedSlots.push(item);
      const sameObject = byMessage.get(m);
      if (sameObject) sameObject.push(item); else byMessage.set(m, [item]);
    }
    entries.push({ id: e.id, zone, slots });
    if (head) zone++;
  }
  // Pi 1.7.0 preserves the originating object in ContextView.messages even when it
  // moves a parallel result into call order. Never match by text, or accept a synthetic
  // result just because its bytes are equal to the bytes of a real contribution.
  let systemIndex = 0;
  const visible = view.messages.filter(m => {
    if (m.role !== 'system') return true;
    if (systems[systemIndex++] !== m) fail('unexpected native system ordering');
    return false;
  });
  if (systemIndex !== systems.length) fail('missing native system contribution');
  const consumed = new Map<Message, number>();
  // A fork can end between the call and its result. Pi renders one missing-result
  // message per absent call, but those messages are not entries. Keep them out of
  // the editable file; only the trusted rendered view can supply them for validation.
  const derived = new Map<string, Map<number, HistoryMessage>>();
  const projected: Item[] = [];
  let round: { ref: string; calls: ToolCall[]; start: number; timestamp: number } | undefined;
  for (const [i, m] of visible.entries()) {
    const used = consumed.get(m) ?? 0, item = byMessage.get(m)?.[used];
    if (item) {
      consumed.set(m, used + 1); projected.push(item);
      if (m.role === 'assistant') round = { ref: item.ref!, calls: m.content.filter(p => p.type === 'toolCall'), start: i + 1, timestamp: m.timestamp };
      else if (m.role !== 'toolResult') round = undefined;
      continue;
    }
    const index = round ? i - round.start : -1;
    const call = round?.calls[index];
    if (!round || !call || m.role !== 'toolResult' || byMessage.has(m) || canonical(m) !== canonical({
      role: 'toolResult', toolCallId: call.id, toolName: call.name, timestamp: round.timestamp,
      isError: true, details: {reason:'missing_result'}, content:[{type:'text', text:'Tool result unavailable: history ends before this call completed.'}],
    })) throw new EditValidationError('native edit: unmatched native message has no source slot');
    const results = derived.get(round.ref) ?? new Map<number, HistoryMessage>();
    results.set(index, jsonCopy(m)); derived.set(round.ref, results);
  }
  if (projected.length !== orderedSlots.length) fail('native projection dropped editable slots');
  // Reconstruct only the absent results for a retained *source assistant*, never
  // for an arbitrary candidate-supplied ID. All real results remain mandatory.
  function validateProjected(items: Item[]) {
    const messages: HistoryMessage[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!, m = item.message;
      messages.push(m);
      const missing = item.ref && derived.get(item.ref);
      if (!missing || m.role !== 'assistant') continue;
      for (const [j, call] of m.content.filter(p => p.type === 'toolCall').entries()) {
        const synthetic = missing.get(j);
        if (synthetic) messages.push(synthetic);
        else {
          const real = items[++i]?.message;
          if (real?.role !== 'toolResult' || real.toolCallId !== call.id) return fail('keep the real results of a partial tool round in call order');
          messages.push(real);
        }
      }
    }
    validateOrder(messages);
  }
  validateProjected(projected);
  const file: File = { ...header, items: jsonCopy(projected) };

  function validateCandidate(value: unknown, allowNewImages = false): Item[] {
    if (!object(value)) throw new EditValidationError('native edit: expected a versioned file');
    const { items, ...candidateHeader } = value;
    if (canonical(candidateHeader) !== canonical(header) || !Array.isArray(items)) throw new EditValidationError('native edit: stale or invalid envelope');
    const seen = new Set<string>();
    const requested: Item[] = items.map((item: unknown) => {
      if (!object(item) || Object.keys(item).sort().join(',') !== 'message,ref') throw new EditValidationError('native edit: invalid item');
      const { ref, message } = item;
      if (ref !== null && typeof ref !== 'string') throw new EditValidationError('native edit: invalid reference');
      const source = ref === null ? undefined : refs.get(ref);
      if (ref !== null && (!source || seen.has(ref))) fail('unknown, stale or duplicate reference');
      if (ref !== null) seen.add(ref);
      validateHistoryMessage(message, source ? [source.message] : [], allowNewImages);
      if (source) {
        const { content: _a, ...oldHeader } = source.message, { content: _b, ...newHeader } = message;
        // A retained user item may gain new plain images, but may not rewrite, drop or
        // reorder its existing opaque parts. Extra signed text is not an image import.
        const oldParts = opaque(source.message), newParts = opaque(message);
        let matched = 0;
        const preserved = allowNewImages && message.role === 'user'
          ? newParts.every(part => {
              if (matched < oldParts.length && canonical(part) === canonical(oldParts[matched])) { matched++; return true; }
              return part.type === 'image';
            }) && matched === oldParts.length
          : canonical(oldParts) === canonical(newParts);
        if (canonical(oldHeader) !== canonical(newHeader) || !preserved) {
          fail('protected metadata, signatures and calls must be preserved on retained items');
        }
      }
      return { ref, message };
    });
    validateProjected(requested);
    return requested;
  }
  function compileRequested(requested: Item[]): ContextEdit[] {
    const seen = new Set(requested.map(i => i.ref));
    if (canonical(requested) === canonical(projected)) return [];
    if (requested.length && !entries.length) fail('no editable entry can anchor the insertion');
    // The *requested* order was checked above. Physically keep parallel results in
    // native source-slot order where possible: Pi renders them in call order. Without
    // this, an unrelated edit could relocate results solely because they finished out of order.
    for (let i = 0; i < requested.length;) {
      if (requested[i]!.message.role !== 'toolResult') { i++; continue; }
      const start = i;
      while (i < requested.length && requested[i]!.message.role === 'toolResult') i++;
      const physical = requested.slice(start, i).sort((a, b) => refs.get(a.ref!)!.ordinal - refs.get(b.ref!)!.ordinal);
      for (const [j, item] of physical.entries()) requested[start + j] = item;
    }
    // Work backwards. Each retained ref stays at its own entry unless a later item must
    // precede it in the old ordering, in which case they share the earlier destination.
    // This constructs a nondecreasing sequence of target entries, without sorting the
    // requested items or writing any unaffected prefix/suffix entries.
    let next = entries.length - 1, nextZone = Infinity;
    const destinations = new Array<number>(requested.length);
    for (let i = requested.length - 1; i >= 0; i--) {
      const ref = requested[i]!.ref;
      if (ref !== null) {
        const source = refs.get(ref)!.entry, sourceZone = entries[source]!.zone;
        if (sourceZone > nextZone) fail('move crosses a host-controlled boundary');
        next = Math.min(next, source); nextZone = sourceZone;
      }
      destinations[i] = next;
    }
    // Place an unreferenced summary at the first removed slot in its gap when one
    // exists, rather than unnecessarily attaching it to the following untouched entry.
    const nextRemoved = new Array<number>(orderedSlots.length + 1);
    nextRemoved[orderedSlots.length] = orderedSlots.length;
    for (let i = orderedSlots.length - 1; i >= 0; i--) {
      nextRemoved[i] = seen.has(orderedSlots[i]!.ref!) ? nextRemoved[i + 1]! : i;
    }
    for (let i = 0; i < requested.length;) {
      if (requested[i]!.ref !== null) { i++; continue; }
      const start = i;
      while (i < requested.length && requested[i]!.ref === null) i++;
      const prev = start ? refs.get(requested[start - 1]!.ref!) : undefined;
      const nextRef = i < requested.length ? refs.get(requested[i]!.ref!) : undefined;
      const removed = nextRemoved[(prev?.ordinal ?? -1) + 1]!;
      const lo = start ? destinations[start - 1]! : 0, hi = i < requested.length ? destinations[i]! : entries.length - 1;
      const anchor = removed < (nextRef?.ordinal ?? orderedSlots.length)
        ? refs.get(orderedSlots[removed]!.ref!)!.entry : (prev ? lo : hi);
      destinations.fill(Math.max(lo, Math.min(hi, anchor)), start, i);
    }
    const buckets = entries.map((): Item[] => []);
    requested.forEach((item, i) => buckets[destinations[i]!]!.push(item));
    return entries.flatMap((e, i): ContextEdit[] => {
      const bucket = buckets[i]!;
      if (canonical(e.slots) === canonical(bucket)) return [];
      return bucket.length ? [{ target: e.id, action: 'replace', messages: jsonCopy(bucket.map(x => x.message)) }] : [{ target: e.id, action: 'omit' }];
    });
  }
  function compile(value: unknown): ContextEdit[] {
    return compileRequested(validateCandidate(value));
  }
  // Fit only newly supplied image bytes. Inherited opaque content is already validated
  // against its own effective slot; it is not a global allowlist for another slot.
  async function compileWithImages(value: unknown, modelForBranch: () => Promise<Model<Api>>): Promise<ContextEdit[]> {
    const requested = validateCandidate(value, true);
    let model: Model<Api> | undefined;
    for (const item of requested) {
      const m = item.message;
      if (m.role !== 'user' || !Array.isArray(m.content)) continue;
      const source = item.ref === null ? undefined : refs.get(item.ref)?.message;
      const prior = new Map<string, number>();
      for (const p of source && Array.isArray(source.content) ? source.content : []) {
        if (p.type === 'image') { const k = canonical(p); prior.set(k, (prior.get(k) ?? 0) + 1); }
      }
      const content: typeof m.content = [];
      for (const p of m.content) {
        if (p.type !== 'image') { content.push(p); continue; }
        const k = canonical(p), n = prior.get(k) ?? 0;
        if (n > 0) { prior.set(k, n - 1); content.push(p); continue; }
        model ??= await modelForBranch();
        const [fitted] = await normalizeNewImages([{ ...m, content: [p] }], [], model);
        if (!fitted || fitted.role !== 'user' || !Array.isArray(fitted.content)) throw new Error('Image normalizer returned no content');
        content.push(...fitted.content);
      }
      item.message = { ...m, content };
    }
    return compileRequested(requested);
  }
  return { file, compile, compileWithImages };
}
