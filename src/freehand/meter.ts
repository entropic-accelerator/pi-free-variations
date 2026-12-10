import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage, Message, Model, Api } from '@earendil-works/pi-ai';
import { defineDoc, defineEntry, UsageDoc, type Conversation, type EntryId, type Harness, type Tx } from '@earendil-works/pi-durable';

type MeterRecord = { turn: number; assistant: EntryId; contextEstimate: number; window: number | null;
  input: number; cached: number; output: number; cost: number | null; costEstimated: boolean; elapsedMs: number; line: string };
type MeterState = { startedAt: number; records: Record<string, MeterRecord> };
export const MeterDoc = defineDoc<MeterState>({ kind: 'pi-freehand.meter', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ startedAt: Date.now(), records: {} }), checkpointWhen: () => true });
export const MeterEntry = defineEntry<MeterRecord>('pi-freehand.meter');

/** Explicit heuristic, never the size of the raw immutable history. Image base64 is not text tokens. */
export function estimateWorkingTokens(messages: readonly Message[]): number {
  let images = 0;
  const projected = messages.map((m) => ({ role: m.role, content: m.content,
    ...(m.role === 'system' ? { sections: m.sections, toolsAdded: m.toolsAdded, toolsRemoved: m.toolsRemoved } : {}) }));
  const text = JSON.stringify(projected, (key, value: unknown) => {
    if (key === 'textSignature' || key === 'thinkingSignature' || key === 'thoughtSignature') return undefined;
    if (value && typeof value === 'object' && 'type' in value && value.type === 'image') { images++; return { type: 'image' }; }
    return value;
  });
  return Math.ceil(Array.from(text).length / 4) + images * 1600;
}

export class Meter {
  constructor(private readonly host: () => { harness: Harness; root: Conversation }, private readonly models: import('@earendil-works/pi-ai/models').Models, private readonly onLine?: (line: string) => void) {}
  async initialize(context: Context): Promise<void> {
    const { root, harness } = this.host();
    if (await harness.snapshot(MeterDoc, root.id, context)) return;
    await root.commit(async (tx) => { await tx.doc(MeterDoc, root.id); }, context);
  }
  async prepare(assistant: EntryId, messages: readonly Message[], context: Context) {
    const { harness, root } = this.host();
    const state = await harness.snapshot(MeterDoc, root.id, context);
    if (!state) throw new Error('Meter is not initialized.');
    if (state.records[assistant]) return undefined;
    const entry = await root.commit((tx) => tx.entry(assistant), context);
    if (!entry?.model?.some((m) => m.role === 'assistant')) throw new Error('Meter boundary is not an assistant response.');
    const usage = await harness.snapshot(UsageDoc, root.id, context);
    const modelRef = (await root.agent(context)).model;
    const models = usage?.models ?? {};
    // Pi 1.7 sums cost counters but retains the FIRST totalFromProvider flag.
    // Recompute provenance from immutable responses, including failed attempts.
    const responses = (await root.context(context)).entries.flatMap((entry) => entry.model ?? [])
      .filter((message): message is AssistantMessage => message.role === 'assistant');
    let input = 0, cached = 0, output = 0, cost = 0, known = true, allProvider = true;
    for (const [key, value] of Object.entries(models)) {
      input += value.input + value.cacheRead + value.cacheWrite; cached += value.cacheRead; output += value.output;
      const slash = key.indexOf('/');
      const catalog = this.models.getModel(key.slice(0, slash), key.slice(slash + 1));
      if (!allCostsReported(responses.filter((message) => `${message.provider}/${message.model}` === key).map((message) => message.usage.cost))) {
        allProvider = false; if (!priced(catalog)) known = false;
      }
      cost += value.cost.total;
    }
    const currentModel = modelRef && this.models.getModel(modelRef.provider, modelRef.modelId);
    const window = currentModel && currentModel.contextWindow > 0 ? currentModel.contextWindow : null;
    const record: MeterRecord = { turn: Object.keys(state.records).length + 1, assistant,
      contextEstimate: estimateWorkingTokens(messages), window, input, cached, output, cost: known ? cost : null, costEstimated: !allProvider,
      elapsedMs: Math.max(0, Date.now() - state.startedAt), line: '' };
    record.line = `[harness] turn ${record.turn} | context ~${record.contextEstimate} / ${window ?? '?'} tokens | total in ${input} (cached ${cached}) out ${output} | ${known ? `${allProvider ? '$' : '~$'}${cost.toFixed(6)}` : 'cost unknown'} | ${(record.elapsedMs / 1000).toFixed(1)}s elapsed`;
    return { record, message: { role: 'user' as const, content: record.line, timestamp: Date.now() } };
  }
  // Models is the guarded metadata facade; no inference is performed by the meter.
  async commit(tx: Tx, record: MeterRecord): Promise<void> {
    const { root } = this.host(); const doc = await tx.doc(MeterDoc, root.id);
    if (doc.records[record.assistant]) throw new Error('Concurrent meter emission.');
    doc.records[record.assistant] = record;
    await tx.appendEntry(MeterEntry, root.id, { data: record });
  }
  publish(line: string): void { try { this.onLine?.(line); } catch { /* telemetry cannot invalidate a committed turn */ } }
}
function priced(model: Model<Api> | undefined): boolean {
  // Zero catalog prices can mean unknown; only provider-reported totals establish a genuine zero.
  return !!model && Object.values(model.cost).some((value) => typeof value === 'number' && value > 0);
}

export function allCostsReported(costs: readonly AssistantMessage['usage']['cost'][]): boolean {
  return costs.length > 0 && costs.every((cost) => cost.totalFromProvider === true);
}
