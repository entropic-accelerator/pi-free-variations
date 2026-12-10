export type Case = { id: string; args: unknown[]; expected: { value: unknown } | { error: string } };
export type Task = { id: string; title: string; contract: string; starter: string; examples: string; cases: (seed: number) => Case[] };
export function random(seed: number) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x1_0000_0000; };
}
const value = (id: string, args: unknown[], expected: unknown): Case => ({ id, args, expected: { value: expected } });
const error = (id: string, args: unknown[], name: string): Case => ({ id, args, expected: { error: name } });
const ledger: Task = {
  id: 'ledger', title: 'Idempotent integer ledger aggregation',
  contract: `Repair solution.mjs to export netByAccount(records). Each record has nonempty string id and account fields and a safe-integer cents field (positive, zero or negative). Return an array of [account, totalCents] pairs sorted by JavaScript's default string sort order; include zero totals. Repeated records with the same id/account/cents count once. Reusing an id with different account or cents throws Error. Invalid record shapes/types or a non-array input throw TypeError. If any running account sum is not a safe integer, throw RangeError. Do not mutate inputs. Extra record properties are ignored.`,
  starter: `export function netByAccount(records) {\n  const totals = {};\n  for (const row of records) totals[row.account] = (totals[row.account] || 0) + Number(row.cents);\n  return Object.entries(totals);\n}\n`,
  examples: `import { netByAccount } from './solution.mjs';\nimport assert from 'node:assert/strict';\nassert.deepEqual(netByAccount([{id:'a',account:'shop',cents:100},{id:'a',account:'shop',cents:100},{id:'b',account:'shop',cents:-25}]), [['shop',75]]);\nassert.deepEqual(netByAccount([]), []);\n`,
  cases(seed) {
    const cases = [value('empty', [[]], []), value('prototype-keys', [[{ id: '__proto__', account: '__proto__', cents: 4 }, { id: 'toString', account: 'constructor', cents: -4 }]], [['__proto__', 4], ['constructor', -4]]),
      value('zero', [[{ id: 'x', account: 'a', cents: 7 }, { id: 'y', account: 'a', cents: -7 }]], [['a', 0]]),
      error('conflict', [[{ id: 'x', account: 'a', cents: 1 }, { id: 'x', account: 'a', cents: 2 }]], 'Error'),
      error('conflicting-account', [[{ id: 'x', account: 'a', cents: 1 }, { id: 'x', account: 'b', cents: 1 }]], 'Error'),
      error('overflow', [[{ id: 'x', account: 'a', cents: Number.MAX_SAFE_INTEGER }, { id: 'y', account: 'a', cents: 1 }]], 'RangeError'),
      error('not-array', [null], 'TypeError'), ...[null, {}, { id: '', account: 'a', cents: 1 }, { id: 'x', account: '', cents: 1 }, { id: 'x', account: 'a', cents: '1' }, { id: 'x', account: 'a', cents: 0.5 }, { id: 'x', account: 'a', cents: 1e20 }].map((row, i) => error(`invalid-${i}`, [[row]], 'TypeError'))];
    const rng = random(seed);
    for (let n = 0; n < 12; n++) {
      const rows: { id: string; account: string; cents: number }[] = [], totals = new Map<string, number>();
      for (let i = 0; i < 20; i++) {
        const row = { id: `id-${i}`, account: ['10', '2', 'alpha', 'zeta'][Math.floor(rng() * 4)]!, cents: Math.floor(rng() * 2001) - 1000 };
        rows.push(row); if (rng() < 0.6) rows.push({ ...row });
        totals.set(row.account, (totals.get(row.account) ?? 0) + row.cents);
      }
      cases.push(value(`seeded-${n}`, [rows], [...totals].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
    }
    return cases;
  },
};
function referenceOrder(graph: Record<string, string[]>, targets: string[]): string[] {
  const needed = new Set<string>();
  const visit = (id: string) => {
    if (!Object.hasOwn(graph, id)) throw new RangeError('unknown node');
    if (needed.has(id)) return;
    needed.add(id); for (const dep of graph[id]!) visit(dep);
  };
  targets.forEach(visit);
  const ordered: string[] = [];
  while (needed.size) {
    const next = [...needed].filter((id) => graph[id]!.every((dep) => !needed.has(dep))).sort()[0];
    if (next === undefined) throw new Error('cycle');
    needed.delete(next); ordered.push(next);
  }
  return ordered;
}
const buildOrder: Task = {
  id: 'build-order', title: 'Deterministic dependency scheduling',
  contract: `Repair solution.mjs to export planBuild(graph, targets). graph maps node IDs to arrays of dependency IDs; targets is an array of IDs. Inputs have valid shapes. Return every node needed by targets exactly once, with dependencies before dependents. At each step choose the lexicographically smallest currently ready node using JavaScript's default string sort order, not DFS order. Duplicate edges/targets are allowed. Ignore unreachable nodes, including unreachable cycles or unknown dependencies. A reachable unknown ID throws RangeError; a reachable cycle throws Error. Empty targets return []. Do not mutate inputs. Node IDs can be any nonempty string, including object-prototype property names.`,
  starter: `export function planBuild(graph, targets) {\n  const seen = new Set(), order = [];\n  function visit(node) {\n    if (seen.has(node)) return;\n    seen.add(node);\n    for (const dep of graph[node] || []) visit(dep);\n    order.push(node);\n  }\n  targets.forEach(visit);\n  return order;\n}\n`,
  examples: `import { planBuild } from './solution.mjs';\nimport assert from 'node:assert/strict';\nassert.deepEqual(planBuild({app:['lib','assets'],lib:[],assets:[]}, ['app']), ['assets','lib','app']);\nassert.deepEqual(planBuild({unused:['unused']}, []), []);\n`,
  cases(seed) {
    const cases = [value('empty', [{ unused: ['unused'] }, []], []), value('global-ready-order', [{ a: [], b: [], c: ['a'], z: ['b'] }, ['z', 'c']], ['a', 'b', 'c', 'z']),
      value('duplicates', [{ a: [], b: ['a', 'a'] }, ['b', 'b']], ['a', 'b']), value('unreachable-invalid', [{ a: [], bad: ['unknown'], cycle: ['cycle'] }, ['a']], ['a']),
      value('prototype-keys', [JSON.parse('{"__proto__":[],"constructor":["__proto__"]}') as unknown, ['constructor']], ['__proto__', 'constructor']),
      error('unknown-target', [{ a: [] }, ['missing']], 'RangeError'), error('unknown-dep', [{ a: ['missing'] }, ['a']], 'RangeError'),
      error('cycle', [{ a: ['b'], b: ['a'] }, ['a']], 'Error'), error('self-cycle', [{ a: ['a'] }, ['a']], 'Error')];
    const rng = random(seed);
    for (let n = 0; n < 12; n++) {
      const graph: Record<string, string[]> = {};
      for (let i = 0; i < 12; i++) graph[`n${i}`] = Array.from({ length: i }, (_, j) => `n${j}`).filter(() => rng() < 0.25).reverse();
      const targets = ['n11', 'n8']; cases.push(value(`seeded-${n}`, [graph, targets], referenceOrder(graph, targets)));
    }
    return cases;
  },
};
const csv: Task = {
  id: 'csv', title: 'Quoted delimited-text parser',
  contract: `Repair solution.mjs to export parseCSV(text), returning an array of rows, each an array of string fields. Support commas, LF and CRLF record separators, quoted fields containing commas/newlines, and doubled quotes inside quoted fields. Quoted content preserves its exact characters (including CRLF). A quote may start only at the beginning of a field; after its closing quote only comma, record separator or EOF is valid. Bare CR outside quotes, unclosed quotes, quotes inside unquoted fields, and characters after a closing quote throw SyntaxError. Empty input returns []; an empty line is ['']; a trailing record separator adds no phantom row. Do not trim whitespace. Input is always a string.`,
  starter: `export function parseCSV(text) {\n  return text.split('\\n').map(line => line.split(','));\n}\n`,
  examples: `import { parseCSV } from './solution.mjs';\nimport assert from 'node:assert/strict';\nassert.deepEqual(parseCSV('name,note\\nAda,"x,y"\\n'), [['name','note'],['Ada','x,y']]);\nassert.deepEqual(parseCSV(''), []);\n`,
  cases(seed) {
    const cases = [value('empty', [''], []), value('empty-line', ['\n'], [['']]), value('empty-fields', [',,'], [['', '', '']]),
      value('escaped', ['"a""b",c'], [['a"b', 'c']]), value('multiline', ['"a\r\nb",z\r\n'], [['a\r\nb', 'z']]),
      value('whitespace', [' a ," b "\n\n'], [[' a ', ' b '], ['']]), value('trailing-comma', ['a,\n'], [['a', '']]),
      ...['"unfinished', 'a"b', '"a"x', 'a\rb', '"a" ', 'a,"b"c'].map((text, i) => error(`invalid-${i}`, [text], 'SyntaxError'))];
    const rng = random(seed), alphabet = ['hello', 'x,y', 'a"b', 'one\ntwo', '', '😀', ' space ', 'x\r\ny'];
    for (let n = 0; n < 12; n++) {
      const rows = Array.from({ length: 5 }, () => Array.from({ length: 4 }, () => alphabet[Math.floor(rng() * alphabet.length)]!));
      const separator = n % 2 ? '\r\n' : '\n';
      const encoded = rows.map((row) => row.map((field) => `"${field.replaceAll('"', '""')}"`).join(',')).join(separator) + (n % 3 ? separator : '');
      cases.push(value(`seeded-${n}`, [encoded], rows));
    }
    return cases;
  },
};
export const TASKS: readonly Task[] = [ledger, buildOrder, csv];
export function taskById(id: string): Task {
  const task = TASKS.find((task) => task.id === id); if (!task) throw new Error(`Unknown task: ${id}`); return task;
}
export function taskFiles(task: Task): Record<string, string> {
  return { 'solution.mjs': task.starter, 'example.test.mjs': task.examples, 'README.md': `${task.title}\n\n${task.contract}\n` };
}
export function taskPrompt(task: Task): string {
  return `${task.contract}\n\nWork on task files only in the working directory; you may use a context file explicitly provided by your harness. Do not inspect other trial directories or the evaluator. Only solution.mjs will be copied for grading; keep it self-contained with no third-party dependencies. You may create local tests. Visible examples are in example.test.mjs and can be run with node --test example.test.mjs; grading uses additional cases. No network access is needed. Finish with a short explanation of the changes.`;
}
export const EXPORTS: Record<string, string> = { ledger: 'netByAccount', 'build-order': 'planBuild', csv: 'parseCSV' };
