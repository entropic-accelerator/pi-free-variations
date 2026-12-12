# Reset, configuration and explicit compaction in the native preview

The three head-transition failures recorded on the PR #9 baseline are now positive paired checks. This is a result for the **local preview**, not a shipping backend change or a claim of complete API parity. The dependency remains `@earendil-works/pi-durable@1.7.0`.

## Reproduce

```sh
npm ci --ignore-scripts --no-audit --no-fund
npx vitest run tests/parity-heads.test.mjs tests/native-manual-compaction.test.ts \
  tests/native-edit-compiler.test.ts tests/native-edit-writer.test.ts
```

The [paired tests](../../tests/parity-heads.test.mjs) seed a temporary SQLite session and copy it **after close**. One arm uses stock `Conversation` methods and native context edits. The other uses the public preview CLI, including its file-based editing and real guarded adapter. Both make requests only to a scripted loopback HTTP server. Each CLI operation reopens the session. Comparisons check logical branch history and delivery, not timestamps, generated IDs or the presence of FreeHand-specific meter notes.

| Operation | What the pairing verifies |
|---|---|
| Reset with handoff | No adapter call for reset. The new head is the reset marker itself and shows only the handoff. Input after a file edit sends the revised handoff. Forking at the marker retains the original handoff; forking before shows the old prefix. The marker and past views remain unchanged. |
| Manual compaction | With `keepRecentTokens: 1` and a nonempty prefix, exactly one explicit summary request includes the supplied focus. Pi places `pi.compaction` with reason `manual` and the retained entry as its head. The summary can be revised and dispatched after reopen without changing the raw marker, earlier views or forks. |
| Configuration | Model-only and model-plus-instruction changes persist. After an instruction change the next input sees the positional system update. A file cannot forge that content. It can still edit ordinary items, and later requests use the selected model. Forks from entries before and after the change dispatch with the corresponding configuration. |
| No automatic compaction | Even a context-overflow response ends the run without retrying with a summary. The test checks the terminal result, adapter request count and absence of `pi.compaction`. |

## What keeps the transition safe

- The [host](../../src/native-host.ts) reconciles the current branch's pending edit before invoking Pi. Reset and compaction publish a new file bound to the placed head, not a reinterpretation of old refs. A pre-transition envelope is rejected without a request or a transcript change. The [writer test](../../tests/native-edit-writer.test.ts) simulates interruption after native reset placement: unchanged prior bytes can be refreshed, but changed bytes remain intact for inspection.
- [The compiler](../../src/freehand/native-edit-compiler.ts) issues refs to the effective user contributions of known reset/summary markers, never to selectors, metadata, system text or declarations. Protected system positions separate editable regions. Pi owns the transcript projection, including the system baseline after a head change.
- [Manual summary authorization](../../src/freehand/native-compaction.ts) is not a blanket `completeSimple` exception. It binds Pi's chosen prefix and prompt framing to an explicitly requested native task, branch, invocation signal, model and provider session. A permit is consumed once; an unsolicited task, modified payload or inappropriate options fail before the adapter. The hook does not provide a summary or replace outgoing messages. The pinned stock task chooses the cut and places the summary. Generation requests still need ordinary per-request approval and round receipts.

## Limits

Controls operate at idle branch boundaries; they do not queue behind a running edit. Authorization is process-local: a process loss is not permission to send another summary on recovery. Control operations have no idempotency key. Inspect the transcript before retrying after an interruption. Only loopback catalog models and the pinned native request format were tested. Full historical view details, bounded reads, fork options and resumable watches remain separate work. Automatic summarization, release activation and benchmarks were not enabled.
