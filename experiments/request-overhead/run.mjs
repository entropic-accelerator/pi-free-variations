#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalJson, extractSurface, measureRequest, normalizeRequest, sha256, TASK, TOKENIZER } from './measure.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const TIMEOUT = 60_000;
const MODEL = 'gpt-6-astra';
async function json(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!response.ok) throw new Error(`Metadata download failed: ${response.status} ${url}`);
  return response.json();
}
async function download(url, path, algorithm, expected, encoding = 'hex') {
  if (!url.startsWith('https://')) throw new Error('Archive download requires HTTPS');
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  if (!response.ok) throw new Error(`Archive download failed: ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length > 150_000_000) throw new Error('Archive exceeds 150 MB audit limit');
  if (createHash(algorithm).update(data).digest(encoding) !== expected) throw new Error('Archive integrity verification failed');
  await writeFile(path, data);
  return sha256(data);
}
function childEnv(home, extra = {}) {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, USER: 'audit', LOGNAME: 'audit',
    LANG: 'en_US.UTF-8', TERM: 'dumb', CI: '1', PI_OFFLINE: '1', NODE_DISABLE_COMPILE_CACHE: '1', ...extra };
}
function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let output = '';
    const collect = (data) => { output = (output + data.toString()).slice(-12_000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${basename(command)} timed out`)); }, TIMEOUT);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${basename(command)} exited ${code}: ${output}`));
      else resolvePromise(output.trim());
    });
  });
}
async function capturePi(packageDir, workspace, home, agentDir) {
  const captured = Promise.withResolvers();
  let child;
  let logs = '';
  let received = false;
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST' || request.url !== '/v1/responses') throw new Error('Unexpected capture route');
      let bytes = 0;
      const parts = [];
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 2_000_000) throw new Error('Capture body too large');
        parts.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(parts).toString());
      received = true;
      captured.resolve(body);
      // No generated model response, no tool calls. The process is stopped below.
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'AUDIT_CAPTURE_COMPLETE', type: 'invalid_request_error' } }));
    } catch (error) { captured.reject(error); response.destroy(); }
  });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  const flags = ['--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-context-files', '--no-approve', '--no-session', '--mode', 'json', '--print',
    '--provider', 'openai', '--model', MODEL, '--thinking', 'high'];
  let timer;
  let exited;
  try {
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({
      providers: { openai: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'audit-dummy-not-a-credential' } },
    }));
    child = spawn(process.execPath, ['--import', join(HERE, 'network-guard.mjs'),
      join(packageDir, 'dist/bundle/cli.js'), ...flags, TASK], {
      cwd: workspace, env: childEnv(home, { PI_CODING_AGENT_DIR: agentDir, AUDIT_CAPTURE_PORT: String(port) }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const collect = (data) => { logs = (logs + data.toString()).slice(-12_000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.on('error', (error) => captured.reject(error));
    exited = new Promise((done) => child.once('close', (code) => {
      if (!received) captured.reject(new Error(`Pi exited ${code} before capture: ${logs}`));
      done();
    }));
    timer = setTimeout(() => captured.reject(new Error(`Pi capture timed out: ${logs}`)), TIMEOUT);
    return { request: await captured.promise, flags };
  } finally {
    clearTimeout(timer);
    child?.kill('SIGKILL');
    if (exited) await exited;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

function report(result) {
  const lines = [
    '# Experiment 001: current request overhead', '',
    `Captured: ${result.capturedAt}`, '',
    '**Independent measurement; no comparison with paper results.**', '',
    result.sourceSelection === 'latest-published-releases'
      ? 'Latest published releases were resolved at run time, then frozen for this run. No paid model calls or tool execution.'
      : 'This run replays previously recorded release artifacts. No paid model calls or tool execution.', '',
    '| Configuration | Version | Instructions | Tool schemas | Total tokens | Tools |',
    '|---|---|---:|---:|---:|---:|',
    ...result.configurations.map((c) => `| ${c.label} | ${c.version} | ${c.metrics.instructionTokens} | ${c.metrics.toolSchemaTokens} | ${c.metrics.totalTokens} | ${c.metrics.toolCount} |`),
    '', '## Method', '',
    `- Common provider format: OpenAI Responses; model identity: \`${MODEL}\`; reasoning: high.`,
    `- Common user message: \`${TASK}\` (excluded from counts).`,
    `- Local tokenizer: ${TOKENIZER.package} ${TOKENIZER.version}, \`${TOKENIZER.encoding}\`. These are not provider-billed counts.`,
    '- Instruction text: top-level instructions plus system/developer message text in order, joined with two newlines.',
    '- Tool schemas: all function declarations, including Pi positional additional_tools blocks; compact JSON with recursively sorted object keys. Array order and all schema fields are preserved.',
    '- Total = instruction tokens + tool-schema tokens, counted separately. Role framing, HTTP/JSON envelopes, user input, reasoning configuration and other request metadata are excluded.',
    '- Normalize only environment-specific paths to /workspace, /session, /opt/pi and /home/audit; cache identity is redacted. Path normalization is not prompt shortening.',
    '- Upstream Pi: real clean headless CLI request captured on a loopback HTTP server; default core tools, personal/project resources and extensions disabled.',
    '- Upstream FreeHand: bare headless runtime stopped at its pre-network sending callback; shipped prompt/default tool schema; progress_updates remains its headless default.',
    '- Durable baseline: actual baseline extension selection through the Harness, captured using a faux model; then serialized with the installed real OpenAI adapter and intercepted before transport.',
    '- Durable FreeHand fixture: nonfunctional, request-only design specimen. It cannot execute tools or manage context. Its counts are not measurements of a completed FreeHand port.',
    '', '## Interpretation and limits', '',
    'FreeHand is captured through its bare headless runtime, not its CLI frontend. The CLI normally adds an environment context block to the user message; that wrapper is intentionally absent here so the task input is identical. These counts are not a measurement of the complete default FreeHand CLI request.',
    '',
    'The fixture deliberately has no required command-description argument, whereas the current upstream FreeHand tool has one. Its smaller schema is a design difference, not evidence that durability reduces overhead.',
    '',
    'These results describe this clean first-request configuration, not every interactive/default setup. The two upstreams use their latest published releases, not unreleased main-branch commits. The local baseline keeps this project\'s existing dependency versions; they are reported rather than upgraded for the experiment.',
    '',
    'A smaller prefix does not establish better accuracy, lower total task cost or faster completion. Current tool descriptions are counted verbatim, including any command-description instructions. JSON key-order and path conventions affect local counts; use the saved normalized requests and exact tokenizer to reproduce them.',
    '',
    'Archives were downloaded and integrity-checked, not installed into this project. Pi\'s self-contained published bundle and FreeHand\'s stdlib runtime need no dependency installation. No npm package-age policy was changed; the audit does execute current upstream code in credential-free child processes with network guards. These guards are not an OS sandbox.',
    '', '## Artifacts', '',
    '- `results.json`: versions, source URLs/hashes, capture modes, metrics and environment.',
    '- `captures/*.json`: sanitized provider request bodies (no headers or credentials).',
    '- `surfaces/*.instructions.txt` and `surfaces/*.tools.json`: exact counted components.',
    '- `sources.json`: release/archive metadata; `audit-source.json`: hashes of the local experiment implementation.',
    '',
  ];
  return lines.join('\n');
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: { out: { type: 'string' }, sources: { type: 'string' } }, strict: true });
  const capturedAt = new Date().toISOString();
  const out = resolve(values.out ?? join(ROOT, 'experiments/results', `request-overhead-${capturedAt.replace(/[:.]/g, '-')}`));
  // Refuse to mix a new experiment with old captures.
  await mkdir(dirname(out), { recursive: true });
  await mkdir(out, { recursive: false });
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'pi-request-audit-')));
  const home = join(temp, 'home');
  const workspace = join(temp, 'workspace');
  const agentDir = join(home, '.pi/agent');
  const session = join(temp, 'session');
  try {
    await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(workspace), mkdir(join(out, 'captures')), mkdir(join(out, 'surfaces'))]);
    await writeFile(join(workspace, 'task.md'), TASK);
    console.error('Resolving current upstream releases and verifying archives…');
    let sources;
    if (values.sources) sources = JSON.parse(await readFile(resolve(values.sources), 'utf8'));
    else {
      const [pi, fh] = await Promise.all([
        json('https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/latest'),
        json('https://pypi.org/pypi/freehand-ai/json'),
      ]);
      const sdist = fh.urls.find((entry) => entry.packagetype === 'sdist');
      if (!sdist || !pi.dist.integrity?.startsWith('sha512-')) throw new Error('Missing release integrity metadata');
      sources = {
        selection: 'latest-published-releases', resolvedAt: capturedAt,
        pi: { version: pi.version, url: pi.dist.tarball, integrity: pi.dist.integrity, gitHead: pi.gitHead ?? null },
        freehand: { version: fh.info.version, url: sdist.url, sha256: sdist.digests.sha256 },
      };
    }
    const piArchive = join(temp, 'pi.tgz');
    const fhArchive = join(temp, 'freehand.tar.gz');
    sources.pi.archiveSha256 = await download(sources.pi.url, piArchive, 'sha512', sources.pi.integrity.slice(7), 'base64');
    sources.freehand.archiveSha256 = await download(sources.freehand.url, fhArchive, 'sha256', sources.freehand.sha256);
    await writeFile(join(out, 'sources.json'), JSON.stringify(sources, null, 2) + '\n');
    const piDir = join(temp, 'pi/package');
    const fhDir = join(temp, 'freehand', `freehand_ai-${sources.freehand.version}`);
    await run('python3', [join(HERE, 'unpack.py'), piArchive, join(temp, 'pi')], { env: childEnv(home) });
    await run('python3', [join(HERE, 'unpack.py'), fhArchive, join(temp, 'freehand')], { env: childEnv(home) });
    const piPackage = JSON.parse(await readFile(join(piDir, 'package.json'), 'utf8'));
    if (piPackage.version !== sources.pi.version) throw new Error('Pi archive version mismatch');
    const fhVersion = await readFile(join(fhDir, 'src/freehand/__init__.py'), 'utf8');
    if (!fhVersion.includes(`__version__ = "${sources.freehand.version}"`)) throw new Error('FreeHand archive version mismatch');
    console.error('Capturing clean first requests without model calls…');
    const pi = await capturePi(piDir, workspace, home, agentDir);
    const freehandFile = join(temp, 'freehand-request.json');
    await run('python3', ['-I', join(HERE, 'capture-freehand.py'), fhDir, session, freehandFile, join(workspace, 'task.md')], {
      cwd: workspace, env: childEnv(home, { AUDIT_DUMMY_KEY: 'audit-dummy-not-a-credential' }),
    });
    const captures = [
      { id: 'upstream-pi', label: 'Upstream Pi (headless core)', version: sources.pi.version, capture: 'loopback-http', request: pi.request, flags: pi.flags },
      { id: 'upstream-freehand', label: 'Upstream FreeHand (headless runtime)', version: sources.freehand.version, capture: 'pre-network-callback', request: JSON.parse(await readFile(freehandFile, 'utf8')) },
    ];
    const project = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    for (const mode of ['baseline', 'fixture']) {
      const file = join(temp, `${mode}.json`);
      await run(process.execPath, ['--import', join(HERE, 'network-guard.mjs'), join(HERE, 'capture-durable.mjs'), mode, workspace, file, TASK], {
        cwd: workspace, env: childEnv(home, { AUDIT_CAPTURE_PORT: '0' }),
      });
      captures.push({ id: `durable-${mode}`, label: mode === 'baseline' ? 'Our durable baseline' : 'Our FreeHand fixture (NOT functional)',
        version: `${project.version} / durable ${project.dependencies['@earendil-works/pi-durable']}`,
        capture: 'harness-hook-then-real-adapter', request: JSON.parse(await readFile(file, 'utf8')), fixture: mode === 'fixture' });
    }
    const replacements = [[piDir, '/opt/pi'], [workspace, '/workspace'], [session, '/session'], [home, '/home/audit'], [temp, '/audit-run']];
    // macOS can expose both /var and /private/var spellings of the same paths.
    for (const [from, to] of [...replacements]) if (from.startsWith('/private/')) replacements.push([from.slice('/private'.length), to]);
    // Save every sanitized body before parsing, so a future upstream shape change is diagnosable.
    for (const capture of captures) {
      await writeFile(join(out, 'captures', `${capture.id}.json`),
        JSON.stringify(normalizeRequest(capture.request, replacements), null, 2) + '\n');
    }
    const configurations = [];
    for (const { request, ...info } of captures) {
      const normalized = normalizeRequest(request, replacements);
      const text = JSON.stringify(normalized, null, 2) + '\n';
      await writeFile(join(out, 'captures', `${info.id}.json`), text);
      const surface = extractSurface(normalized);
      const metrics = measureRequest(normalized);
      await writeFile(join(out, 'surfaces', `${info.id}.instructions.txt`), surface.instructions);
      await writeFile(join(out, 'surfaces', `${info.id}.tools.json`), canonicalJson(surface.tools));
      configurations.push({ ...info, metrics, capturedBodySha256: sha256(JSON.stringify(request)), normalizedBodySha256: sha256(text) });
    }
    const sourceFiles = ['package.json', 'package-lock.json', 'src/config.ts', 'src/profiles/baseline.ts', 'dist/config.js', 'dist/profiles/baseline.js',
      ...['run.mjs', 'measure.mjs', 'capture-durable.mjs', 'capture-freehand.py', 'fixture.mjs', 'network-guard.mjs', 'unpack.py', 'recount.mjs'].map((file) => `experiments/request-overhead/${file}`)];
    const auditSource = Object.fromEntries(await Promise.all(sourceFiles.map(async (file) => [file, sha256(await readFile(join(ROOT, file)))])));
    await writeFile(join(out, 'audit-source.json'), JSON.stringify(auditSource, null, 2) + '\n');
    const installedVersions = {};
    for (const name of ['@earendil-works/pi-durable', '@earendil-works/pi-ai', '@earendil-works/pi-schema', 'js-tiktoken']) {
      installedVersions[name] = JSON.parse(await readFile(join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
    }
    if (installedVersions['js-tiktoken'] !== TOKENIZER.version) throw new Error('Tokenizer version differs from the declared counting protocol');
    const result = { experiment: '001-request-overhead', schemaVersion: 1, capturedAt, tokenizer: TOKENIZER,
      model: MODEL, task: TASK, installedVersions, sourceSelection: values.sources ? 'replay-recorded-sources' : 'latest-published-releases', sources,
      environment: { node: process.version, python: await run('python3', ['--version'], { env: childEnv(home) }), platform: process.platform, arch: process.arch },
      counting: 'instruction text plus canonical tool JSON; separate token counts summed; normalized paths; no framing or user message',
      configurations };
    await writeFile(join(out, 'results.json'), JSON.stringify(result, null, 2) + '\n');
    await writeFile(join(out, 'report.md'), report(result));
    console.table(configurations.map((c) => ({ configuration: c.id, instructions: c.metrics.instructionTokens, schemas: c.metrics.toolSchemaTokens, total: c.metrics.totalTokens, tools: c.metrics.toolCount })));
    console.log(`Audit artifacts: ${out}`);
    return result;
  } catch (error) {
    // Never leave a failed attempt looking like a completed experiment.
    await writeFile(join(out, 'FAILED.txt'), `${String(error)}\n`);
    throw error;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
