# Native transcript comparison: do not activate the preview yet

The baseline comparison tested preview `89767b3` (PR #8; **not** the shipping FreeHand profile) against stock `@earendil-works/pi-durable@1.7.0`. At that baseline, a fork immediately after an assistant tool call and before its result matched native history but could not dispatch. The incomplete-round and head-transition rows now check their fixes. The public-control rows below now compare the host itself with the stock API. These are scoped regression checks, not a shipping activation or a claim about every operation on every history.

## Operation matrix

| Operation | Result | Where to reproduce or inspect |
|---|---|---|
| Read a historical message array before/after an edit; inspect immutable originals | **Matches** for tested multi-message replacement, omission and nested forks. The host returns the complete native `ContextView` alongside the selected conversation ID, including the head, active entries and effective contributions. | [Reads, fixture and sources](reads.md) |
| Fork at visible parent/ancestor entries; reject off-branch selectors | **Matches** for tested prefixes, including a nested fork at an ancestor-owned entry, before/after an edit, and after reopen. Later edits and child-only records do not leak backwards. | [Reads](reads.md); [CLI branch isolation control](../../tests/native-cli-loopback.test.mjs) |
| Fork document policies: `asOf`, `current`, `initial` | **Matches** on closed database copies. With labeled test documents, the rewindable marker comes from the selected entry, the current marker from the immediate parent at fork time, and the local marker is fresh. Agent instructions come from the selected entry. Pi snapshots inspect both branches; these are not new preview document APIs. | [Paired state test](../../tests/parity-fork-state.test.ts); pinned `dist/session/forks.js` (`prepareForkDocumentCopies`), `dist/harness/harness.js` (`#create`) |
| Choose fork options | **Matches in the paired fixture.** Explicit task ownership, agent overrides, and trusted initialization participate in the creating commit. The child sees historical state plus overrides; failed initialization is atomic. CLI flags are data-only. Local-model and no-auto-compaction policies remain in force. | [Paired state test](../../tests/parity-fork-state.test.ts); [`NativeHost.fork`](../../src/native-host.ts) |
| Submit input or `continue` on a fork ending at an incomplete tool round | **Matches in the paired fixture.** Fork at the assistant entry before its result. Separate input and continue forks on stock and preview each answer in one local HTTP request. Native context retains Pi’s missing-result message; the editable file never gives it an entry or ref, and the tool is not replayed. The adjacent real-result fork remains a positive control. | [Paired reproducer](../../tests/parity-partial-round.test.ts); pinned `dist/harness/context.js` (`MISSING_RESULT_TEXT`); [`exportNativeContext`](../../src/freehand/native-edit-compiler.ts) |
| Entry range, ordering, pages | **Matches in the paired fixture.** Native `entries` pages compare equal in ascending and descending order, including inclusive bounds, ancestor records and opaque continuation after reopen. `transcript --at` remains a full ascending scan up to a visible selector. | [Reads](reads.md) |
| Live window, mounted documents, reconnect and backfill | **Matches on the live writer.** Both arms observe mounted document changes and window rollover; after reconnect, bounded backfill restores the visible history without later parent rows. The CLI exposes persisted windows, not a live subscription. | [Reads](reads.md) |
| Reset with handoff, then edit/input/reopen | **Matches in the paired fixture.** The preview publishes fresh refs for the handoff. Its effective content can be revised without modifying the reset record or earlier context. | [Head transitions](heads.md) |
| Explicit compaction with a nonempty prefix | **Matches in the paired fixture.** Pi's requested summary is placed with its retained suffix, remains editable and survives reopen. Automatic compaction stays disabled. | [Head transitions](heads.md) |
| Configure then edit/input/reopen | **Matches in the paired fixture.** The new model and positional system content reach later requests; immutable history and system protection survive edits. | [Head transitions](heads.md) |

### Method and limits

The read/fork comparisons seed or copy **closed** SQLite sessions and compare equivalent entry selectors, not incidental UUIDs. Stock-only writes prepare histories or inspect documents; the host arm exercises its public APIs when they exist. The [head comparisons](heads.md) run the preview through its public controls and compare with direct stock operations. Intended FreeHand content (editable notes, branch metering and protected system data) need not equal a stock transcript byte-for-byte. The comparison concerns entry visibility, effective history and what the next request can actually use. No claim about every provider, all document types, interactive UI, or migrating pre-native files.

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

Head-transition verification (PR #11): `npm run check` passed typecheck, **195 tests across 35 files**, and build. Five paired cases cover the new controls and no automatic summarization on overflow. Both scheduler scripts passed again, including all four negative dispatch cases and the restart-after-commit case. Tests used local SQLite, faux models and scripted loopback HTTP; the shipping backend was not changed.

Public-control verification (PR #12): `npm run check` passed typecheck, **199 tests across 36 files**, and build. Both scheduler scripts passed: the four rejected approval cases sent no affected request, and restart after SQLite commit preserved one edit and one tool effect. [Passive inspection](../../tests/native-passive-inspection.test.mjs) left the active source DB, WAL, manifest and an unfinished context edit byte-for-byte unchanged and made zero HTTP requests. This is still a native preview; no existing session, shipping default or historical benchmark was changed.
