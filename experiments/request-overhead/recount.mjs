#!/usr/bin/env node
// Recount saved, sanitized captures without fetching sources or executing upstream code.
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { measureRequest } from './measure.mjs';

const directory = resolve(process.argv[2] ?? 'experiments/request-overhead/fixtures/2026-12-09');
const results = [];
for (const id of ['upstream-pi', 'upstream-freehand', 'durable-baseline', 'durable-fixture']) {
  const request = JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8'));
  const metrics = measureRequest(request);
  results.push({ configuration: id, instructions: metrics.instructionTokens,
    schemas: metrics.toolSchemaTokens, total: metrics.totalTokens, tools: metrics.toolCount });
}
console.table(results);
