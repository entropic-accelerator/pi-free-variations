# Native request timing: Pi Durable 1.7.0

A committed `afterTools` edit reached the next request. An edit appended *during* that request's `beforeRequest` hook changed the current head but not the already-prepared request. When the probe withheld approval for a missing or unsuccessful receipt, no **post-tool** call reached either the model adapter or the HTTP server. The initial request in each case was intentional: it elicited the tool round.

| Scenario (one submission each) | Prepared cutoffs (example entry IDs) | Calls entering adapter | Loopback HTTP calls (after tool) | Submission |
|---|---|---:|---:|---|
| Receipt and edit committed together | 11, 16 | 2 | 2 (1) | done |
| No scheduled boundary task; receipt absent | 11, 14 | 1 | 1 (0) | unanswered |
| Boundary task records failure and ends failed | 11, 16 | 1 | 1 (0) | unanswered |

## Reproduce

From this branch, using Node 26.15.0 (observed), run:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node experiments/native-request-timing/probe.mjs
```

The probe is self-checking and the counts above repeated in two consecutive runs. Add `--capture` to print the complete synthetic adapter message arrays and HTTP bodies. The only server is bound to `127.0.0.1` on an ephemeral port; the Responses adapter gets a dummy auth value and scripted SSE replies. No real credentials, external provider, benchmarks or production edits.

## What was compared

The `noop` tool has no side effects. On success the boundary task replaces one seed entry's `ORIGINAL` contribution with `COMMITTED`, appending the receipt in the same transaction. On every prepared request the fixture rereads the native context at the generation checkpoint's cutoff. For its single tool round it identifies the required assistant and result entries from raw history (not from a success callback), and requires an accepted receipt identifying both. After prepare on the second request, the fixture appends a deliberately late replacement, `LATE`. The native head then contains `LATE`, but the adapter receives `COMMITTED`. This late commit tests timing; it is **not** where production imports should be performed.

The adapter tap sits *after* the existing one-use dispatch guard. For each actual adapter call the full message array must deeply equal a fresh historical context read at the corresponding cutoff. The probe independently checks the exact second HTTP `input`: tool definition, `COMMITTED`, submitted user input, function call, paired result, with no continuation ID. Both failure submissions reach the second request checkpoint, deny approval for the specific expected reason, and fault at the guard before entering the adapter. Merely throwing from `beforeRequest` is not sufficient.

## Limits

This exercises real Pi scheduling, extension hooks and provider conversion with in-memory storage. It does not prove production integration, arbitrary multi-round receipt discovery, guard identity across concurrent branches or interrupted/restarted execution. A production implementation must determine the required receipts from the native run/round records even across omissions, forks and resume; the small fixture uses a bounded raw prefix in a fresh single-round conversation. Keep testing crash recovery, stale/mismatched approvals, file conflicts and exact branch/cutoff identity before replacing the shipping bridge.
