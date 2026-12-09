import type { Message } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import { fingerprint, jsonCopy } from './json.js';

type Identity = { provider: string; modelId: string; sessionId: string };
type Approval = Identity & { messages: Message[]; hash: string };
export class RequestGuardError extends Error {
  constructor(reason: string) { super(`Editable context request blocked: ${reason}`); this.name = 'RequestGuardError'; }
}
const dispatch = new Set(['stream', 'complete', 'completeSimple', 'streamDeferred', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify']);

/** No approval token goes into JSON or the prompt. Approvals cannot survive cloning or restart. */
export function createRequestGuard(base: Models, required: () => boolean = () => true) {
  const approvals = new WeakMap<Message, Approval>();
  const models = new Proxy(base, {
    get(target, key) {
      if (key === 'streamSimple') {
        const stream: Models['streamSimple'] = (model, request, options) => {
          if (!required()) return target.streamSimple(model, request, options);
          {
            const first = request.messages[0];
            const approval = first && approvals.get(first);
            if (first) approvals.delete(first); // consume even on validation failure
            if (!approval) throw new RequestGuardError('no one-use context approval');
            if (Object.keys(request).some((key) => key !== 'messages') ||
              request.messages.length !== approval.messages.length ||
              request.messages.some((message, i) => message !== approval.messages[i]) ||
              fingerprint(request.messages) !== approval.hash) throw new RequestGuardError('approved messages changed');
            if (model.provider !== approval.provider || model.id !== approval.modelId || options?.sessionId !== approval.sessionId) {
              throw new RequestGuardError('model or provider session changed');
            }
          }
          // The base adapter may mutate its inputs; hand it a separate, already checked snapshot.
          return target.streamSimple(model, { ...request, messages: jsonCopy(request.messages) }, { ...options, disableContinuation: true });
        };
        return stream;
      }
      if (typeof key === 'string' && dispatch.has(key)) return (...args: unknown[]) => {
        if (required()) throw new RequestGuardError(`${key} is unsupported for editable context`);
        return Reflect.apply(Reflect.get(target, key) as (...args: unknown[]) => unknown, target, args);
      };
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    models,
    approve(messages: readonly Message[], identity: Identity): Message[] {
      const copy = jsonCopy([...messages]);
      if (!copy[0]) throw new RequestGuardError('empty context');
      approvals.set(copy[0], { ...identity, messages: [...copy], hash: fingerprint(copy) });
      return copy;
    },
  };
}
export type RequestGuard = ReturnType<typeof createRequestGuard>;
