# Exact move/insert check — Pi Durable 1.7.0

**Result: complete rounds can move in the tested fixture, but not every reorder accepted by FreeHand v1 can be represented verbatim.** Native model context orders parallel tool results by the order of the calls in their assistant message. Keeping the calls unchanged while swapping only their results is a minimal counterexample.

## Reproduce

From repo root, with Node supporting `node:sqlite` (observed 26.15.0):

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build
node experiments/native-placement/probe.mjs
```

Two final runs passed on independent temporary SQLite databases with zero faux provider calls. `pass:true` means the positive assertions **and the expected mismatch** were observed. No scheduler, tool execution, paid calls, profile changes or benchmark. Project code is built only to invoke its existing v1 validator.

## Positive observations

The fixture gives two identical user messages (including timestamp) different entry/slot references. A complete two-call round is moved before both, the duplicates exchange source positions and a new user message goes between them. A replacement anchors the affected block; omissions displace existing contributions; the right sibling stays in its source entry and the newer unexported suffix stays last. The script checks exact native message arrays, not counts or role strings. A second edit at a fresh effective slot changes the duplicate originally on the right. A child forked at the first edit then changes the *other* duplicate without changing the parent. Raw source records remain deeply equal in both histories. Message text matching cannot distinguish the two source identities; provenance here comes from the explicit input references and the emitted correspondence, not inference from duplicate bytes.

## Negative observation and decision

1. The production `validateEdit` accepts `[assistant(calls a,b), result(b), result(a)]` given the same round exported with results `a,b`. Its pair validation requires a pending matching call, not pending-call order.
2. On a disposable fork, the native replacement contribution stores `[assistant(a,b), result(b), result(a)]` exactly. The effective model view from `context({at})` is nevertheless `[assistant(a,b), result(a), result(b)]`. In locked Pi Durable's `dist/harness/context.js`, `orderToolResults` emits results by iterating the assistant's calls. This is not fixed by changing which entry anchors the replacement. Reordering calls would alter the requested assistant content.
3. **Recommendation for approval:** retain arbitrary moves of complete valid rounds when native derivation is exact; explicitly reject an intra-round result permutation that disagrees with native ordering, keep the last accepted view and explain the mismatch. Do not accept then silently canonicalize, or bypass native history with dispatch substitution. The exact-order reduction relative to v1 requires a policy decision. This probe's mismatch is intentionally committed only on a disposable fixture fork; a real importer must detect it before committing an accepted edit.

This is a constructive mapping for selected ranges, not the production compiler: it takes declared affected entries/slots, not arbitrary untrusted files, and does not implement guard checks, protected-entry detection, range selection, crash recovery, signed content handling or real adapter transport. The fixture does not establish general support for every move or insertion.
