import type { Models } from '@earendil-works/pi-ai/models';
import { estimateWorkingTokens } from '../freehand/meter.js';
export type Limits = { maxRequests: number; maxOutputTokens: number; maxTurns: number; deadlineMs: number; maxCostUsd: number };
export type DispatchEvent = { kind: 'start'; ordinal: number; estimatedContextTokens: number; at: string } |
  { kind: 'finish'; ordinal: number; usage: import('@earendil-works/pi-ai').Usage; stopReason: string; at: string };
export function budgetModels(base: Models, limits: Limits, emit: (event: DispatchEvent) => void) {
  const started = performance.now();
  const stats = { dispatches: 0, reportedCostUsd: 0, stopped: null as string | null };
  const deny = (reason: string): never => { stats.stopped = reason; throw new Error(`Benchmark stopped: ${reason}`); };
  const stream: Models['streamSimple'] = (model, request, options) => {
    if (performance.now() - started >= limits.deadlineMs) return deny('deadline');
    if (stats.stopped) return deny(stats.stopped);
    if (stats.dispatches >= limits.maxRequests) return deny('request_limit');
    if (stats.reportedCostUsd >= limits.maxCostUsd) return deny('cost_threshold');
    const ordinal = ++stats.dispatches;
    emit({ kind: 'start', ordinal, at: new Date().toISOString(), estimatedContextTokens: estimateWorkingTokens(request.messages) });
    const events = base.streamSimple(model, request, { ...options, maxTokens: Math.min(options?.maxTokens ?? limits.maxOutputTokens, limits.maxOutputTokens) });
    void events.result().then((response) => {
      if (!Number.isFinite(response.usage.cost.total) || response.usage.cost.total < 0) throw new Error('Invalid reported cost');
      stats.reportedCostUsd += response.usage.cost.total;
      emit({ kind: 'finish', ordinal, at: new Date().toISOString(), usage: response.usage, stopReason: response.stopReason });
    }).catch(() => { stats.stopped = 'accounting_error'; });
    return events;
  };
  const denied = new Set(['stream', 'complete', 'streamDeferred', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify']);
  const models = new Proxy(base, { get(target, key) {
    if (key === 'streamSimple') return stream;
    // Pi's baseline compactor uses completeSimple; count and limit it too.
    if (key === 'completeSimple') return ((...args: Parameters<Models['streamSimple']>) => stream(...args).result());
    if (typeof key === 'string' && denied.has(key)) return () => deny(`unsupported_dispatch_${key}`);
    const value: unknown = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { models, stats };
}
