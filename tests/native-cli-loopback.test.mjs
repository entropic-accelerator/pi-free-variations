import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';
import { beforeAll, expect, it } from 'vitest';

const run = promisify(execFile);
const cli = resolve('dist/native-cli.js');
beforeAll(() => {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json']);
}, 45_000);

import { respond } from './fixtures/native-loopback-response.js';
const textOf = (content) => typeof content === 'string' ? content : content.filter(x => 'text' in x).map(x => x.text).join('');
const userTexts = messages => messages.filter(m => m.role === 'user').map(m => textOf(m.content)).filter(t => !t.startsWith('[harness] turn '));
const shellQuote = s => `'${s.replaceAll("'", "'\\''")}'`;
function replaceUser(path, from, to) {
  // Exercise the CLI's real Bash tool. Edit only the selected user item, not other
  // messages (assistant tool arguments can themselves mention the old user text).
  const code = `const fs=require('node:fs'); const [expected,old,next]=process.argv.slice(1); const p=process.env.FREEHAND_CONTEXT; if(p!==expected) throw Error('wrong branch context path'); const d=JSON.parse(fs.readFileSync(p,'utf8')); const i=d.items.find(({message:m}) => m.role==='user' && (m.content===old || (Array.isArray(m.content) && m.content.some(x=>x.text===old)))); if(!i) throw Error('user slot not found'); if(typeof i.message.content==='string') i.message.content=next; else i.message.content.find(x=>x.text===old).text=next; fs.writeFileSync(p,JSON.stringify(d));`;
  return { command: [process.execPath, '-e', code, path, from, to].map(shellQuote).join(' ') };
}

it('reopens native sessions for CLI inspection, fork, bound input/continue and resume without replay', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'branch-cli-'));
  const session = join(temp, 'session');
  const workspace = join(temp, 'workspace');
  const home = join(temp, 'home');
  let server;
  const wire = [], queue = [];
  try {
    await mkdir(workspace); await mkdir(home);
    server = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      wire.push(body);
      const step = queue.shift();
      if (!step) { res.writeHead(400); res.end('unscripted request'); return; }
      respond(res, wire.length, step);
    });
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    const address = `http://127.0.0.1:${server.address().port}/v1`;
    async function command(name, ...args) {
      const { stdout } = await run(process.execPath, [cli, name, '--session', session, ...args.map(String)], {
        cwd: workspace, timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
        // Do not let the CLI discover host auth, home-directory caches, proxies, or credentials.
        env: { PATH: process.env.PATH, HOME: home, NO_PROXY: '127.0.0.1', OPENAI_API_KEY: 'loopback-only' },
      });
      return JSON.parse(stdout);
    }
    const contents = async (cid, at) => (await command('context', '--conversation', cid, ...(at === undefined ? [] : ['--at', at]))).messages;
    const transcript = async cid => (await command('transcript', '--conversation', cid)).entries;
    const fork = async (cid, at) => (await command('fork', '--conversation', cid, '--at', at)).conversationId;
    const input = (cid, key, prompt) => command('input', '--conversation', cid, '--request-id', key, '--prompt', prompt);
    const file = cid => join(session, 'sessions', String(cid), 'context.json');
    const key = 'testing-key';
    const original = 'ORIGINAL ROOT ITEM', edited = 'EDITED ROOT ITEM', childEdit = 'CHILD-ONLY REVISION';
    const root = (await command('init', '--workspace', workspace, '--model', 'openai/gpt-6-sol', '--base-url', address)).conversationId;
    expect(root).toEqual(expect.any(Number));
    queue.push(replaceUser(file(root), original, edited), 'root final');
    const admitted = await input(root, key, original);
    expect(admitted.status).toBe('done');
    expect(admitted.submissionId).toBeDefined();
    expect(wire.map(body => userTexts(body.input))).toEqual([[original], [edited]]);
    const rootRows = await transcript(root);
    const before = rootRows.find(e => e.kind === 'pi.tool-result').id;
    const after = rootRows.find(e => e.kind === 'pi-freehand.native-edit' && e.edits?.length).id;
    const last = rootRows.find(e => e.kind === 'pi.assistant' && e.id > after).id;
    const rawUser = rootRows.find(e => e.kind === 'pi.user');
    expect(userTexts(rawUser.model)).toEqual([original]);
    const beforeView = await contents(root, before), afterView = await contents(root, after);
    expect(userTexts(beforeView)).toEqual([original]);
    expect(userTexts(afterView)).toEqual([edited]);
    expect(await input(root, key, original)).toMatchObject({ submissionId: admitted.submissionId, status: 'done' });
    await expect(input(root, key, 'same key, different input')).rejects.toThrow(/request ID already used for different input/i);
    expect(await command('resume', '--conversation', root, '--request-id', key)).toMatchObject({ submissionId: admitted.submissionId, status: 'done' });
    const parentBytes = await readFile(file(root));

    const early = await fork(root, before), late = await fork(root, after);
    expect(new Set([early, late, root]).size).toBe(3);
    expect(userTexts(await contents(early))).toEqual([original]);
    expect(userTexts(await contents(late))).toEqual([edited]);
    expect(await contents(late, before)).toEqual(beforeView);
    expect(await contents(late, after)).toEqual(afterView);
    const ancestorFork = await fork(late, before);
    expect(userTexts(await contents(ancestorFork))).toEqual([original]);
    expect((await transcript(late)).filter(e => e.id <= after)).toEqual(rootRows.filter(e => e.id <= after));
    expect((await command('inspect')).conversations.map(c => c.id).sort((a,b)=>a-b))
      .toEqual([root, early, late, ancestorFork].sort((a,b)=>a-b));
    await expect(contents(early, after)).rejects.toThrow(/not visible/);
    await expect(fork(late, last)).rejects.toThrow(/not visible/);
    await expect(command('resume', '--conversation', late, '--request-id', key)).rejects.toThrow(/no such request/i);
    expect(wire).toHaveLength(2); // reads, forks (including rejected ones), retries and resume generated nothing

    // Same request ID as the root is a distinct branch-local admission. The child edits
    // a contribution owned by the ancestor and gets another input after it finishes.
    queue.push(replaceUser(file(late), edited, childEdit), 'child final', 'second child answer');
    const childRun = await input(late, key, 'first child input');
    expect(childRun.status).toBe('done'); expect(childRun.submissionId).not.toBe(admitted.submissionId);
    expect(userTexts(wire[2].input)).toEqual([edited, 'first child input']);
    expect(userTexts(wire[3].input)).toEqual([childEdit, 'first child input']);
    const second = await input(late, 'second', 'second child input');
    expect(second.status).toBe('done'); expect(second.submissionId).not.toBe(childRun.submissionId);
    expect(userTexts(wire[4].input)).toEqual([childEdit, 'first child input', 'second child input']);
    expect(await input(late, key, 'first child input')).toMatchObject({ submissionId: childRun.submissionId, status: 'done' });
    expect(await command('resume', '--conversation', late, '--request-id', 'second')).toMatchObject({ submissionId: second.submissionId });
    const continuation = await command('continue', '--conversation', late, '--request-id', 'finished');
    expect(continuation.status).toBe('unanswered');
    expect(JSON.stringify(continuation)).toContain('nothing_to_answer');
    expect(await command('continue', '--conversation', late, '--request-id', 'finished')).toMatchObject({ submissionId: continuation.submissionId });
    expect(await readFile(file(root))).toEqual(parentBytes);
    expect(JSON.parse(await readFile(file(late), 'utf8')).conversationId).toBe(late);
    expect(await contents(root, after)).toEqual(afterView);
    expect(userTexts(await contents(root))).toEqual([edited]);
    expect(await transcript(root)).toEqual(rootRows);
    expect(wire).toHaveLength(5);

    // In contrast, the early fork ends with a paired tool result. Native continue
    // answers *that* prefix without a new user message; it is not a parent retry.
    queue.push('answered the original outstanding tool result');
    const answer = await command('continue', '--conversation', early, '--request-id', 'answer');
    expect(answer.status).toBe('done');
    expect(userTexts(wire[5].input)).toEqual([original]);
    expect(wire[5].input.some(m => m.type === 'function_call_output')).toBe(true);
    expect(await command('resume', '--conversation', early, '--request-id', 'answer')).toMatchObject({ submissionId: answer.submissionId });
    expect(await transcript(root)).toEqual(rootRows);
    expect(wire).toHaveLength(6); expect(queue).toHaveLength(0);
  } finally {
    if (server?.listening) { server.closeAllConnections(); await new Promise(ok => server.close(ok)); }
    await rm(temp, { recursive: true, force: true });
  }
}, 120_000);

it('reads one window from a separate writer mid-run and resumes after it commits, without driving it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cli-window-'));
  const session = join(dir, 'session');
  let held,
    count = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {
      /* consume the provider request, but hold its reply */
    }
    count++;
    held = res;
  });
  const command = async (...args) =>
    JSON.parse(
      (
        await run(process.execPath, [cli, ...args, '--session', session], {
          timeout: 15000,
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            NO_PROXY: '127.0.0.1',
            OPENAI_API_KEY: 'loopback-only',
          },
        })
      ).stdout,
    );
  let writer;
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    const root = (
      await command(
        'init',
        '--workspace',
        dir,
        '--model',
        'openai/gpt-6-sol',
        '--base-url',
        `http://127.0.0.1:${server.address().port}/v1`,
      )
    ).conversationId;
    const branch = ['--conversation', String(root)];
    writer = command('input', ...branch, '--request-id', 'only-request', '--prompt', 'held input');
    writer.catch(() => {}); // inspected below, including in cleanup on assertion failure
    await expect.poll(() => !!held, { timeout: 5000 }).toBe(true);
    const first = await command('window', ...branch, '--min', '1');
    expect(first.entries).toHaveLength(1);
    const cutoff = first.entries[0].id;
    expect(await command('window', ...branch, '--from', String(cutoff + 1))).toMatchObject({
      entries: [],
      before: cutoff,
    });
    respond(held, count, 'answer after snapshot');
    expect(await writer).toMatchObject({ status: 'done' });
    const second = await command('window', ...branch, '--from', String(cutoff + 1));
    expect(second.before).toBe(cutoff);
    expect(JSON.stringify(second.entries)).toContain('answer after snapshot');
    expect(count).toBe(1);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    await writer?.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
