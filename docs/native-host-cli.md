# Historical inspection and forks (native preview only)

This separate entry point uses new-format sessions, Pi Durable 1.7.0, and an explicitly supplied **local**, OpenAI Responses-compatible test endpoint. It does not enable the native backend in the shipping profile. No API credentials or historical benchmark assets are required. `init` requires a new or empty directory; there is no importer, reader, or write mode for pre-native sessions. Keep those files as they are.

## Try it

Build once with `npm ci && npm run build`. Point `LOCAL_RESPONSES_URL` at your scripted local endpoint (`http://127.0.0.1:PORT/v1`). Commands print JSON. The sequence below uses `jq` only to carry IDs between commands. The first scripted response should be a final answer for this short example; see the CLI integration tests for an editing tool round.

```sh
set -eu
work=$(mktemp -d)
session="$work/session"
native() { node dist/native-cli.js "$@" --session "$session"; }
root=$(native init --workspace "$work" --model openai/gpt-6-sol \
  --base-url "$LOCAL_RESPONSES_URL" | jq -r .conversationId)
native input --conversation "$root" --request-id original --prompt 'Inspect this project.'
native inspect
native transcript --conversation "$root"
at=$(native transcript --conversation "$root" | jq -r '.entries | map(select(.kind == "pi.assistant")) | last.id')
native context --conversation "$root" --at "$at"
child=$(native fork --conversation "$root" --at "$at" | jq -r .conversationId)
native continue --conversation "$child" --request-id try-continue
native input --conversation "$child" --request-id followup --prompt 'Describe this branch.'
native resume --conversation "$child" --request-id followup
```

- **`inspect`, `transcript`, `context`, `entries`, `window`** do not run the scheduler. `inspect` lists native conversations and their parent/fork points. `transcript` returns the selected conversation's fork-visible raw entries (optionally through `--at ENTRY`); `context` returns native effective model messages at the selected visible entry or current head. Ancestor entries are selectable only within the inherited prefix; an entry from a sibling or later parent is an error. Inspection opens the source SQLite database read-only and backs it up to a private temporary database before attaching a read-only Pi harness. Pi's pinned SQLite storage constructor invokes schema initialization; taking a SQLite online backup lets us use its public APIs without running initialization on the source, including when there is a WAL. This costs time and temporary disk proportional to session size.
- **`fork`** creates a conversation at an immutable entry without submitting or generating. A result entry before its edit and the edit receipt itself are different fork points. Forks inherit history, not live tasks, pending submissions or an environment snapshot. A fresh branch file is created lazily on its first prepared request; a passive fork can be inspected immediately without materializing an editable file. Bash resolves `$FREEHAND_CONTEXT` to `sessions/<conversation-id>/context.json`; output logs live beside that file. The workspace and filesystem are shared, not sandboxed.
- **`input`, `continue`, `resume`** explicitly address one conversation and request key. Use a new key for new work; retry the same input with the same key, or resume an existing submission by key. Native continue is not a replay; e.g. continuing a transcript ending in a final answer can return `nothing_to_answer`. Asking for progress drives the **session-wide** scheduler: selecting a conversation does not promise other already-pending work cannot progress. Writer commands use the exclusive session lease; do not edit branch files concurrently with their boundaries.

### Inspect a historical view, page entries, or initialize a fork

`context --conversation ID [--at ENTRY]` returns the selected conversation ID and Pi's `ContextView`: the applicable `head` (omitted from JSON if absent), raw active `entries`, one effective message array in `contributions` per entry, and the ordered model `messages`. A dropped or replaced contribution does not rewrite the entry's original `model` payload. Use `transcript` for all raw visible records, including those outside the active context.

`entries` reads **one native page**, newest first by default. `--min-entry` / `--max-entry` are inclusive numeric bounds on this branch's visible rows, not entry selectors. Pass the opaque JSON `next` as `--cursor` on the next call with the same conversation and filters. An absent `next` ends the scan. Unlike a single historical query, multiple fresh CLI opens do not freeze the entire database; use a fixed upper bound to exclude later appends.

```sh
page=$(native entries --conversation "$child" --order descending --limit 20)
printf '%s\n' "$page" | jq '.items'
if cursor=$(printf '%s\n' "$page" | jq -ec '.next // empty'); then
  native entries --conversation "$child" --limit 20 --cursor "$cursor"
fi
native fork --conversation "$root" --at "$at" --instructions 'Review only this branch.' --max-turns 3
```

For trusted host callers `host.fork(parent, at, {ownership, agent, init})` uses Pi's creation transaction: copy the historical state, apply `agent`, then call `init(tx, childId)`. Throwing aborts the fork. The CLI exposes data-only `--instructions`, `--model openai/<catalog-id>` and `--max-turns`. It does not load callbacks or init scripts. The same loopback-catalog and disabled automatic compaction policy applies to child sessions. Forks do not start generation. Supplying a value outside FreeHand's supported runtime policies does not opt out of its dispatch guard.

### Watch a live writer, or inspect one window

For a one-time view from a separate process, use `native window --conversation "$child" --min 2 --max 3`. The JSON includes `conversation`, `entries`, mounted built-in `docs`, and `before` if older records precede the window. To reconnect, pass `--from N` with the last seen entry ID plus one. `from` is inclusive; if too many entries accumulated, Pi returns the newest `min` entries. Backfill missing rows with `entries`; IDs can have holes. There is **no CLI subscription**. Each invocation reads one consistent persisted snapshot. An already-open snapshot host stays fixed. SQLite may maintain transient `-shm` / `-wal` sidecar files; passive inspection does not import branch edits or change committed rows.

For live updates attach to the **existing writer**. Pi's watch sees commits as they are adopted by its harness, including changes to mounted documents without new entries. If the listener falls behind, Pi can fold updates into the next frame. A read-only host refuses a live `watch()` rather than presenting a frozen backup as a subscription.

```js
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// host: the NativeHost already driving this session; id: the selected conversation.
const transcript = await host.transcriptRenderer(id, { pageSize: 20 });
async function accept(value, ctx) {
  let view = transcript.merge(value);
  let gap;
  while ((gap = view.items.find(item => item.kind === 'gap'))) {
    view = await transcript.fillGap(gap, ctx);
  }
  // Render view.items and view.docs. For an `earlier` item call loadEarlier(ctx).
}
async function attach() {
  const watch = await host.watch(id, { ...transcript.resume, min: 20, max: 40 });
  await accept(watch.value, BACKGROUND_CONTEXT); // also handle a gap on initial reconnect
  watch.start(async (frame, ctx) => {
    if (frame.kind === 'value') await accept(frame.value, ctx);
  });
  return watch;
}
const watch = await attach();
// ... drive the conversation or await client disconnect ...
await watch.stop(); // reuse attach() and the same renderer to resume this conversation
```

See the [live and reconnect comparison](../tests/parity-reads.test.mjs) for gap filling on the initial reconnect value and explicit cancellation. The [process-level CLI test](../tests/native-cli-loopback.test.mjs) reads a window while a local provider response is held, then reads the completed answer via a new snapshot; neither read makes a provider request.

### Change the current head or agent configuration

```sh
native reset --conversation "$child" --handoff 'Continue from this note.'
native configure --conversation "$child" --instructions 'Check the failing test first.'
native compact --conversation "$root" --instructions 'Retain decisions and unresolved tests.'
```

These controls require an idle conversation; resume an unfinished input before changing its history. They first reconcile eligible local file edits. `reset` starts a native head with optional user handoff; `configure` changes instructions and/or `--model openai/<catalog-id>` (still loopback). Pi emits any positional system change when preparing the next request. The file never exposes system messages as editable slots. A fork gets the configuration **as of its selected entry**, not whatever configuration the parent has today.

`compact` explicitly asks Pi to select and summarize a prefix. A short history may have nothing to summarize. For a small scripted fixture, pass `--keep-recent-tokens 1` at initialization; this changes retention, **not** whether compaction starts. Automatic compaction is disabled. Reset and summary markers stay in the raw transcript; the new file can edit their effective user content without changing the marker. Old envelopes are not reusable. If a file conflict prevents publication, preserve the changed bytes for inspection rather than copying old refs into the new head. Unlike `input`, these controls do not have request IDs: inspect the current transcript before retrying after interruption.

To reproduce the credential-free host/CLI checks, run `npx vitest run tests/native-cli-loopback.test.mjs tests/native-host-resume.test.ts tests/native-admission.test.ts tests/native-host-format.test.ts`. The CLI test supplies its own scripted HTTP server, so no separate endpoint is needed. It exercises six local requests, including an edit by real Bash, a child-only edit, and a continue from a tool result. A separate test closes a host with an HTTP request in flight, forks without generating, and resumes the original admission without duplicating the user entry. An interrupted model request may be sent again; this is not exactly-once delivery to a remote service.

## Images, usage and recovery

The preview now requires a `pi-freehand/native-host-v2` manifest. Use a fresh session rather than rewriting an earlier manifest. The shipping entry point and old files are unchanged.

- [Image import](native-edit-compiler.md#importing-an-image-in-a-native-session) validates new inline user image bytes and fits them to the **selected conversation's** model before committing the native edit. The fitted image is the one sent on the next guarded request. An invalid tool edit is archived without replacing accepted history.
- [Usage](native-branch-meter.md) is local to each conversation. A child sees the meter lines at its fork point but its first local line is turn 1. The final line appears before the answer so native `continue` does not mistake it for another user prompt.
- For a [qualifying rejection](native-provider-recovery.md) the host appends a compensating native edit and admits **one** branch-local continuation. The provider must cite a uniquely attributable changed user content part in the actual Responses payload; a bare 400 or an unrelated field does not qualify. Compensation restores that edit's targets by native entry ID. It does not rewind the transcript, delete the failed request/response history, erase later tool results, or change another conversation. Resuming the original request key resolves its saved continuation. Forks do not inherit spent recovery budgets.

Reproduce with `npx vitest run tests/native-branch-features.test.ts tests/native-image-model.test.ts tests/native-images-loopback.test.mjs tests/native-meter.test.ts tests/native-recovery.test.mjs`. All use temporary sessions and local fixtures. The combined test scripts eight HTTP requests: a parent and child each submit an image, receive an indexed rejection and recover; a second child rejection receives no continuation. These checks do not establish arbitrary head/reset/compaction parity, exactly-once remote delivery, model quality or performance. Automatic summarization and production activation remain off.
