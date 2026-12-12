# Native transcript comparison: do not activate the preview yet

The baseline comparison tested preview `89767b3` (PR #8; **not** the shipping FreeHand profile) against stock `@earendil-works/pi-durable@1.7.0`. At that baseline, a fork immediately after an assistant tool call and before its result matched native history but could not dispatch. The incomplete-round row below now checks the fix; the other blockers still reproduce, so passing the suite does **not** establish full parity.

## Operation matrix

| Operation | Result | Where to reproduce or inspect |
|---|---|---|
| Read a historical message array before/after an edit; inspect immutable originals | **Matches** for tested multi-message replacement, omission and nested forks. Preview returns messages rather than the complete native `ContextView` (no effective contributions or selected head in the result). | [Reads, fixture and sources](reads.md) |
| Fork at visible parent/ancestor entries; reject off-branch selectors | **Matches** for tested prefixes, including a nested fork at an ancestor-owned entry, before/after an edit, and after reopen. Later edits and child-only records do not leak backwards. | [Reads](reads.md); [CLI branch isolation control](../../tests/native-cli-loopback.test.mjs) |
| Fork document policies: `asOf`, `current`, `initial` | **Matches** on closed database copies. With labeled test documents, the rewindable marker comes from the selected entry, the current marker from the immediate parent at fork time, and the local marker is fresh. Agent instructions come from the selected entry. Pi snapshots inspect both branches; these are not new preview document APIs. | [Paired state test](../../tests/parity-fork-state.test.ts); pinned `dist/session/forks.js` (`prepareForkDocumentCopies`), `dist/harness/harness.js` (`#create`) |
| Choose fork options | **Not exposed:** preview creates ownerless forks with fixed defaults. Stock accepts fork-time `agent` changes and `init` in the creating commit. Create stock fork with new instructions and an init callback; preview `fork --instructions ...` rejects the flag. A later write cannot supply the same atomic initialization. | [Paired state test](../../tests/parity-fork-state.test.ts); [`NativeHost.fork`](../../src/native-host.ts); Pi README, “More Conversations and Forks” |
| Submit input or `continue` on a fork ending at an incomplete tool round | **Matches in the paired fixture.** Fork at the assistant entry before its result. Separate input and continue forks on stock and preview each answer in one local HTTP request. Native context retains Pi’s missing-result message; the editable file never gives it an entry or ref, and the tool is not replayed. The adjacent real-result fork remains a positive control. | [Paired reproducer](../../tests/parity-partial-round.test.ts); pinned `dist/harness/context.js` (`MISSING_RESULT_TEXT`); [`exportNativeContext`](../../src/freehand/native-edit-compiler.ts) |
| Entry range, ordering, pages | **Matches** for full ascending scan and visible inclusive upper bound (137 entries). **Not exposed**: descending query, lower bound, caller limit and cursor. A host aggregating internal pages is not parity for bounded reads. | [Reads](reads.md) |
| Live window, mounted documents, reconnect and backfill | **Not exposed.** Stock watch rolls over live commits; resume produces a gap that can be filled. Preview `transcript` gives the final snapshot, not a subscription or resume point. | [Reads](reads.md) |
| Reset with handoff, then edit/input/reopen | **Not exposed; mismatches below host.** Pi preserves earlier views on both arms. The preview's existing file is stale after reset and the fresh fork cannot export the reset handoff. Stock can edit and continue at that head. | [Head transitions, minimal sequences and sources](heads.md) |
| Explicit compaction with a nonempty prefix | **Not exposed; mismatch below host.** Stock places the requested summary, can reopen, edit it and submit again. The guarded preview faults the task before the summarizer, leaving the old head intact. Automatic compaction remained disabled on both arms. | [Head transitions](heads.md) |
| Configure then edit/input/reopen | **Not exposed; mixed below host.** A model-only change with unchanged system content persists and dispatches the edit on the new model. A change of instructions produces a positional system contribution; stock answers, preview cannot export it. Prior views remain intact. | [Head transitions](heads.md) |

### Method and limits

The read/fork comparisons seed or copy **closed** SQLite sessions and compare equivalent entry selectors, not incidental UUIDs. Stock-only writes prepare histories or inspect documents; the host arm exercises its public APIs when they exist. For missing reset/configure/compact controls, [heads.md](heads.md) separately tests command absence and the outcome of the native operation **below** the host with the unmodified preview scheduler, writer and guard. Those calls are diagnostics, not available user commands. Intended FreeHand content (editable notes, branch metering and protected system data) need not equal a stock transcript byte-for-byte. The comparison concerns entry visibility, effective history and what the next request can actually use. No claim about every provider, all document types, interactive UI, or migrating pre-native files.

### Verification

From the repository root on Node 26.15.0:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npx vitest run tests/parity-*.test.*
node experiments/native-scheduler/fixture.mjs
node experiments/native-scheduler/restart.mjs
```

Baseline comparison run: typecheck and build passed; 186 tests across 34 files passed, including 11 paired tests across four files (also rerun separately). The full suite includes SIGKILL context publication/recovery, branch restart, unaffected-profile configuration hashes and faux-profile behavior. The scheduler fixture completed all six acceptance/rejection modes; restart after SQLite edit commit yielded one tool effect, one edit, two guarded local HTTP requests, and fresh approval. No remote inference, benchmark rerun, legacy reader, shipping code change or activation.

Partial-round fix verification: `npm run check` passed all 186 tests, typecheck and build. The updated paired test checks actual adapter messages at the published branch cutoff, the converted missing result against stock, unchanged parent/raw prefixes, and one original Bash effect with no replay. Compiler tests with one missing and one real parallel result reject fabricated/modified results while permitting an edit to the real result. Both scheduler scripts passed; missing, failed, stale and wrong-branch approvals still produced zero affected HTTP requests. No live model was used and no shipping profile was activated.
