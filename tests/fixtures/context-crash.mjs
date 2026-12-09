// Abrupt-process test helper. Uses real SQLite/tasks/Bash, no provider credentials or host lock takeover.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createRequestGuard } from '../../dist/freehand/request-guard.js';
import { createEditableProfile } from '../../dist/profiles/editable.js';
const [directory, point] = process.argv.slice(2);
let armed = false;
let harness, root;
const faux = fauxProvider({ tokensPerSecond: 100_000 });
const models = createModels(); models.setProvider(faux.provider);
const guard = createRequestGuard(models);
const editable = createEditableProfile(directory, () => ({ harness, root }), guard, {
  fault: (stage) => { if (armed && stage === point) process.kill(process.pid, 'SIGKILL'); },
});
const registry = createRegistry(); registry.install(editable.extension);
harness = await Harness.open(await openNodeSqliteStorage(join(directory, 'session.sqlite')), {
  models: guard.models, registry, env: () => new NodeExecutionEnv({ cwd: directory }),
  settings: { retry: { enabled: false }, compaction: { enabled: false }, extensions: [editable.extension] },
}, ctx);
root = await harness.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' }, cwd: directory,
  extensions: [editable.extension], tools: editable.extension.tools, modelTools: editable.extension.tools } });
const script = `const fs=require('fs');const p=${JSON.stringify(editable.bridge.path)};const d=JSON.parse(fs.readFileSync(p));d.messages=[{role:'user',content:'Durable summary',timestamp:1}];fs.writeFileSync(p,JSON.stringify(d));`;
faux.setResponses([() => {
  armed = true;
  return fauxAssistantMessage([fauxToolCall('bash', { command: `node -e '${script.replaceAll("'", "'\\''")}'` })], { stopReason: 'toolUse' });
}]);
const submission = await root.submit({ type: 'input', content: 'Original before crash' }, ctx);
await writeFile(join(directory, 'input.json'), JSON.stringify(submission.id));
await submission.wait(ctx);
throw new Error('Expected SIGKILL during context synchronization');
