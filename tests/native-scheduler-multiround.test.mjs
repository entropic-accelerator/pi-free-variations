import { it } from 'vitest';
import { modes, run } from '../experiments/native-scheduler/fixture.mjs';
import { createRequestGuard } from '../src/freehand/request-guard.ts';
import { createNativeScheduler } from '../src/freehand/native-scheduler.ts';

it.each(modes)('multi-round native scheduler/SQLite/loopback: %s', async (mode) => {
  await run({ mode, createNativeScheduler, createRequestGuard });
});
