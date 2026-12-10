import type { Conversation, Harness } from '@earendil-works/pi-durable';
import type { RequestGuard } from '../freehand/request-guard.js';
import type { BridgeOptions } from '../freehand/context-bridge.js';
import { createEditableProfile } from './editable.js';

/** The full feature layer; earlier profile contracts stay unchanged for existing sessions. */
export function createFreehandProfile(directory: string, host: () => { harness: Harness; root: Conversation }, guard: RequestGuard,
  onMeter?: (line: string) => void, faults: Pick<BridgeOptions, 'fault'> = {}) {
  return createEditableProfile(directory, host, guard, faults, true, onMeter);
}
