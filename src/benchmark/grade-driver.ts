// Executes candidate code in a disposable child. Correctness decisions stay in the parent.
import { pathToFileURL } from 'node:url';
process.once('message', (input: { solution: string; exportName: string; args: unknown[][] }) => {
  void (async () => {
    const module = await import(pathToFileURL(input.solution).href) as Record<string, unknown>;
    const fn = module[input.exportName];
    if (typeof fn !== 'function') throw new Error(`Missing export ${input.exportName}`);
    const results = [];
    for (const args of input.args) {
      const before = JSON.stringify(args);
      try { const value: unknown = await fn(...args); results.push({ value, mutated: JSON.stringify(args) !== before }); }
      catch (error) { results.push({ error: error instanceof Error ? error.name : 'ThrownValue', mutated: JSON.stringify(args) !== before }); }
    }
    if (JSON.stringify(results).length > 1_000_000) throw new Error('Candidate results exceed output limit');
    process.send?.({ results }, () => process.exit(0));
  })().catch((error: unknown) => { process.send?.({ fatal: String(error).slice(0, 2000) }, () => process.exit(1)); });
});
