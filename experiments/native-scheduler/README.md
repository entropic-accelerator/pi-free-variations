# Native edit scheduling — non-default integration

`createNativeScheduler` is an explicitly installed test extension, not the `freehand` profile. It pairs the v2 writer from PR #5 with Pi Durable 1.7.0's real scheduler and the existing mandatory one-use model adapter guard. The records below are from temporary SQLite sessions, real files, and a local scripted HTTP Responses adapter. No live provider, credential, or benchmark is involved.

## Reproduce

From the repository root on a supported Node with `node:sqlite` (tested on 26.15.0):

```
npm ci --ignore-scripts --no-audit --no-fund
npm run check
node experiments/native-scheduler/fixture.mjs
node experiments/native-scheduler/restart.mjs
```

The six multi-round cases are also in Vitest (`npx vitest run tests/native-scheduler-multiround.test.mjs`); the separate subprocess restart script needs `npm run build` first if running on its own.

## Contracts exercised

The fork receives fresh input and its own file. On its first prepared request the extension initializes an export at that cutoff; it never imports an edit in `beforeRequest`. After tools it schedules a durable child of the generation. The operation key binds conversation ID, owning generation ID, and assistant entry ID. Results come from Pi's round slots, in physical entry order for the writer's suffix validation. Only after the writer accepts (or explicitly retains) the native history and acknowledges the file does the child mark completion, atomically with its terminal status. An edit entry without that completion record is insufficient to authorize dispatch.

To decide what *must* have finished, `beforeRequest` reads the active native run and generation checkpoint, and walks **raw**, paginated entries from `run.first` through the fixed request cutoff. For each tool round it requires its own completed receipt for exactly those assistant and result IDs, branch and generation. It cross-checks the number of rounds against `run.turns`. This still works after a later edit prunes an earlier round from effective context. The hook checks the current branch export at the cutoff, verifies the proposed messages equal native `context({at})`, then grants a one-use approval for the exact messages, model and branch provider identity. Merely throwing in a hook is not a dispatch veto in Pi; the adapter guard is required. Provider continuation reuse stays disabled.

Only candidate parse and explicit validation failures can become `invalid-kept`: archive the exact bytes under the branch’s `rejected/<sha256>`, append a receipt with a diagnostic and no edits, verify the same freshness/suffix as usual, and publish the clean file. Storage, publication, unsupported native view, stale commit or other internal failures do not get an approval on that basis.

| Second tool boundary on a native fork | Total requests at adapter and HTTP | Requests after second tool | Result |
|---|---:|---:|---|
| Valid file edit, pruning round one | 3 | 1 | New edit and only round two visible in last request |
| Invalid file reference, safely retained | 3 | 1 | Previous edit plus both tool rounds; exact invalid bytes archived |
| Missing boundary task | 2 | 0 | No approval |
| Boundary fails even after writer returned | 2 | 0 | No approval |
| Completion points to round one's actual receipt | 2 | 0 | No approval |
| Completion names the parent rather than the fork | 2 | 0 | No approval |

For every delivered request the test compares the entire pre-conversion adapter message array with the native historical read on the selected branch. It separately checks the converted HTTP user text, tool pairing/order and absence of a continuation ID. The parent context is unchanged. The negative cases check that the guard blocked the request **for the expected missing/mismatched boundary**; the two prior requests were intentional.

The restart case kills the worker after the writer’s SQLite commit, before its file publication. A new process reopens the same submission without re-admission, recovers its export, and completes the boundary. A single server outlives both workers: two HTTP requests total, exactly one post-tool. The durable effect log has one tool execution; the raw transcript has one receipt/edit. The new guard refuses the saved pre-crash payload with the old model and session identity; the resumed request needs a fresh approval.

## Limits before activation

This tests plain input, a stable model/tool set, complete contiguous tool rounds, a quiescent editor, and one active submission per tested conversation. It deliberately refuses unsupported head or suffix changes and changed files at an unsafe cutoff. It is not admission handling for a second input on an existing writer lease, arbitrary continue/reset/compaction semantics, a CLI or host integration, or evidence that concurrent filesystem writers are safe. The raw run-prefix scan trades speed for an auditable check; no performance claim is made. It assumes trusted installed extensions and the mandatory guard around the harness model registry. Only the one post-commit process interruption was run end-to-end here; loss during an outstanding model request or arbitrary shell side effect is not proven exactly-once. Branch-local metering, normalization of new images, rejection recovery, legacy admission/inspection, and the rest of the parity matrix remain out of scope.
