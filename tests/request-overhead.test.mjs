import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson, countTokens, extractSurface, measureRequest, normalizeRequest, TASK,
} from '../experiments/request-overhead/measure.mjs';

const tool = { type: 'function', name: 'bash', description: 'Run a shell command', parameters: { type: 'object', properties: { command: { type: 'string' } } } };
const user = { role: 'user', content: [{ type: 'input_text', text: TASK }] };
const body = () => ({ instructions: 'Runtime instructions', tools: [structuredClone(tool)], input: [structuredClone(user)] });

describe('request-overhead accounting', () => {
  it('separates instructions from schemas and excludes the user message', () => {
    const request = body();
    const measured = measureRequest(request);
    expect(measured.instructionTokens).toBe(countTokens(request.instructions));
    expect(measured.toolSchemaTokens).toBe(countTokens(canonicalJson(request.tools)));
    expect(measured.totalTokens).toBe(measured.instructionTokens + measured.toolSchemaTokens);
    expect(measured.toolCount).toBe(1);
  });
  it('counts positional tool declarations instead of assuming top-level tools', () => {
    const request = { input: [
      { type: 'additional_tools', role: 'developer', tools: [tool] },
      { role: 'developer', content: 'Runtime instructions' }, user,
    ] };
    expect(measureRequest(request)).toEqual(measureRequest(body()));
  });
  it('joins all system/developer sections in order', () => {
    const request = body();
    request.input.unshift({ role: 'system', content: [{ type: 'input_text', text: 'Second' }, { type: 'text', text: 'Third' }] });
    expect(extractSurface(request).instructions).toBe('Runtime instructions\n\nSecond\n\nThird');
  });
  it('excludes in-band reasoning configuration but refuses unknown configuration fields', () => {
    const request = body();
    request.input.unshift({ type: 'configuration_update', reasoning: { effort: 'high' } });
    expect(measureRequest(request)).toEqual(measureRequest(body()));
    request.input[0].instructions = 'Do not silently ignore this';
    expect(() => measureRequest(request)).toThrow(/configuration update/);
  });
  it('is independent of JSON object key order, not array order', () => {
    expect(canonicalJson({ z: { y: 1, a: 2 }, b: 0 })).toBe(canonicalJson({ b: 0, z: { a: 2, y: 1 } }));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
  it('normalizes longest paths first without changing tool behavior or user text', () => {
    const request = body();
    request.instructions = 'Docs /tmp/a/pi/docs; cwd /tmp/a/work; session /tmp/a/session/transcript.json';
    request.prompt_cache_key = 'unique-identity';
    const normalized = normalizeRequest(request, [
      ['/tmp/a', '/audit-run'], ['/tmp/a/pi', '/opt/pi'], ['/tmp/a/work', '/workspace'], ['/tmp/a/session', '/session'],
    ]);
    expect(normalized.instructions).toBe('Docs /opt/pi/docs; cwd /workspace; session /session/transcript.json');
    expect(normalized.prompt_cache_key).toBe('<session-id>');
    expect(normalized.tools).toEqual(request.tools);
    expect(normalized.input).toEqual(request.input);
    expect(request.prompt_cache_key).toBe('unique-identity');
  });
  it.each([
    ['unexpected assistant', (r) => r.input.push({ role: 'assistant', content: 'Answer' })],
    ['different task', (r) => { r.input[0].content[0].text = 'Other task'; }],
    ['extra user context', (r) => r.input.push(structuredClone(user))],
    ['image', (r) => { r.input[0].content = [{ type: 'input_image', image_url: 'data:...' }]; }],
    ['missing tools', (r) => { r.tools = []; }],
    ['unknown tool type', (r) => { r.tools[0].type = 'unknown'; }],
    ['duplicate declarations', (r) => r.tools.push(structuredClone(tool))],
  ])('fails rather than undercounting %s', (_name, mutate) => {
    const request = body(); mutate(request);
    expect(() => measureRequest(request)).toThrow();
  });
});

describe('recorded current-release captures (offline regression fixtures)', () => {
  const fixtures = new URL('../experiments/request-overhead/fixtures/2026-12-09/', import.meta.url);
  it.each([
    ['upstream-pi', 459, 676, 4], ['upstream-freehand', 248, 356, 1],
    ['durable-baseline', 17, 617, 4], ['durable-fixture', 197, 110, 1],
  ])('recounts %s exactly', async (name, instructions, tools, toolCount) => {
    const request = JSON.parse(await readFile(new URL(`${name}.json`, fixtures), 'utf8'));
    const metrics = measureRequest(request);
    expect(metrics).toMatchObject({ instructionTokens: instructions, toolSchemaTokens: tools, totalTokens: instructions + tools, toolCount });
    expect(JSON.stringify(request)).not.toMatch(/matt\.barlow|Bearer |\/var\/folders\//);
  });
  it('includes current FreeHand command-description instructions', async () => {
    const request = JSON.parse(await readFile(new URL('upstream-freehand.json', fixtures), 'utf8'));
    expect(extractSurface(request).tools[0].parameters.required).toContain('description');
  });
});

it('blocks external network connections in the isolated Node capture process', () => {
  const guard = new URL('../experiments/request-overhead/network-guard.mjs', import.meta.url);
  const result = spawnSync(process.execPath, ['--import', guard.href, '--input-type=module', '-e',
    `import net from 'node:net'; net.connect({host: 'example.com', port: 443});`], {
    encoding: 'utf8', env: { AUDIT_CAPTURE_PORT: '0' }, timeout: 5000,
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Request audit blocked network connection');
});

it('rejects archive traversal and links before extraction outside the work directory', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'audit-unpack-test-'));
  try {
    const archive = join(temp, 'bad.tar.gz');
    const unpack = new URL('../experiments/request-overhead/unpack.py', import.meta.url);
    for (const kind of ['traversal', 'symlink']) {
      execFileSync('python3', ['-c', `import tarfile,sys,io
with tarfile.open(sys.argv[1], 'w:gz') as tf:
 t=tarfile.TarInfo('../escaped' if sys.argv[2]=='traversal' else 'link')
 if sys.argv[2]=='symlink': t.type=tarfile.SYMTYPE; t.linkname='/tmp'
 tf.addfile(t)
`, archive, kind]);
      const result = spawnSync('python3', [unpack.pathname, archive, join(temp, kind)], { encoding: 'utf8' });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Unsafe archive path|not allowed/);
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
});
