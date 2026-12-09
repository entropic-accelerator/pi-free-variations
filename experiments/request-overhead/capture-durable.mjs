// Capture the real baseline before transport serialization, then use Pi AI's normal
// OpenAI adapter to capture the provider payload through onPayload (never the network).
import { writeFile } from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, GenerationTask, Harness, hook, MemoryStorage, section } from '@earendil-works/pi-durable';
import { obj, opt, str, int } from '@earendil-works/pi-schema';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { baselineExtensions } from '../../dist/profiles/baseline.js';
import { RUNTIME } from '../../dist/config.js';
import { FIXTURE_PROMPT, FIXTURE_DESCRIPTION } from './fixture.mjs';

const [mode, cwd, output, task] = process.argv.slice(2);
const context = BACKGROUND_CONTEXT;
const faux = fauxProvider({ tokensPerSecond: 100_000 });
const models = createModels();
models.setProvider(faux.provider);
let messages;
const capture = defineExtension({ name: 'audit.capture', hooks: [hook(GenerationTask, {
  beforeRequest: (request) => { messages = request.messages; },
})] });
const fixture = defineExtension({
  name: 'audit.freehand-request-fixture',
  sections: [section('runtime', () => FIXTURE_PROMPT, { tag: false })],
  tools: [defineTool({
    name: 'bash', description: FIXTURE_DESCRIPTION,
    parameters: obj({ command: str(), timeout_s: opt(int({ minimum: 1 })) }),
    execute: async () => { throw new Error('This request-only fixture cannot execute tools'); },
  })],
});
if (!['baseline', 'fixture'].includes(mode)) throw new Error('Unknown audit mode');
const selected = [...(mode === 'baseline' ? baselineExtensions : [fixture]), capture];
const registry = createRegistry();
for (const extension of selected) registry.install(extension);
faux.setResponses([fauxAssistantMessage('Audit complete')]);
const harness = await Harness.open(new MemoryStorage(), {
  models, registry, env: () => new NodeExecutionEnv({ cwd }),
  settings: mode === 'baseline'
    ? { extensions: selected, compaction: RUNTIME.compaction, retry: RUNTIME.retry, toolExecution: RUNTIME.toolExecution }
    : { extensions: selected, compaction: { enabled: false }, toolExecution: 'sequential' },
}, context);
try {
  const root = await harness.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' }, cwd, extensions: selected } });
  const result = await (await root.submit({ type: 'input', content: task }, context)).wait(context);
  await root.waitForIdle(context);
  if (result.status !== 'done' || !messages) throw new Error('Durable request capture failed');
} finally { await harness.close(context); }

// Run only the model adapter, not a second agent generation. A rejecting onPayload
// callback terminates serialization before HTTP; there is also a process network guard.
const provider = openaiProvider();
const model = provider.getModels().find((model) => model.id === 'gpt-6-astra');
if (!model) throw new Error('Audit model missing from installed Pi AI catalog');
let body;
const stream = provider.streamSimple(model, { messages }, {
  apiKey: 'audit-dummy-not-a-credential', reasoning: 'high',
  onPayload: (payload) => { body = payload; throw new Error('AUDIT_CAPTURE_COMPLETE'); },
});
await stream.result();
if (!body) throw new Error('Provider serialization did not reach onPayload');
await writeFile(output, JSON.stringify(body, null, 2));
