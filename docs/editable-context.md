# Experimental editable context and mandatory request guard

The `editable` profile adds durable working history to the existing Bash loop.
It is a functional intermediate profile, **not a claim of full FreeHand parity**.
The newer [`freehand` profile](freehand-parity.md) builds on this bridge and adds
a meter, new-image support, head/tail output, and bounded provider-rejection rollback.
The limitations below describe `editable` unless stated otherwise.
The `baseline` and `shell` request policies and configuration hashes are unchanged.
Experiment 001's historical request-only fixture and results are unchanged.

```bash
npm run check
node dist/cli.js run --profile editable \
  --session .sessions/editable-example \
  --provider openai --model YOUR_CATALOG_MODEL \
  --cwd /absolute/path/to/workspace \
  --prompt "Your task"
```

A configured provider key is required to run a real model. This implementation was
verified with deterministic providers and loopback HTTP, **not a paid model run**.
The earlier live shell smoke test does not verify the editable profile.

## Two histories

- **Immutable record:** SQLite/Pi Durable entries contain the original input,
  assistant replies, tool calls/results, and small revision audit records.
  `transcript --session DIR` still prints those entries.
- **Working history:** `DIR/transcript.json` contains an editable projection in
  Pi AI's normalized message format, not FreeHand's provider-native `items` format.
  The absolute path is included in the model's runtime instructions.

An example file:

```json
{
  "version": 1,
  "baseRevision": 1,
  "exportId": "host-generated-id",
  "messages": [
    { "role": "user", "content": "A concise working summary", "timestamp": 1 }
  ]
}
```

Keep `version`, `baseRevision`, and `exportId` from the current file. Edit only
`messages`. There are no editable system messages or tool declarations in it.

Supported edits:

- Remove messages or complete tool rounds; reorder complete, paired rounds.
- Add text summaries as user messages with `role`, `content`, and a nonnegative
  integer `timestamp`.
- Edit unsigned text and tool output. Existing assistant/tool metadata must remain
  unchanged; new assistant/tool messages cannot be invented.
- Preserve existing images, signed text, reasoning, and tool calls verbatim, or
  remove complete parts/messages while keeping every call paired with its result.
  New images and rewriting opaque signatures or call arguments are not supported.

Edits are imported **before** newly committed history is appended. Thus the Bash
round performing an edit is retained, while an older removed round stays removed.
System instructions and tool definitions remain host-owned. This separation is
not a sandbox: Bash still runs with the user's permissions.

Local JSON, envelope, and protocol errors retain the accepted history, archive the
rejected bytes under `context-rejected/`, and append a short factual diagnostic to
the working history. Archives may repeat if the process dies before committing an
import. Files are bounded to 16 MiB and must be regular files, not symlinks.

## Dispatch must fail closed

Pi Durable 1.7.0 reports and skips throwing hooks. Therefore `beforeRequest` alone
is not a reliable gate. The host installs a mandatory `Models` wrapper for the
editable profile:

1. Read the generation's **prepared cutoff and attempt** using public task APIs.
2. Synchronize the working view at that cutoff, not the newest visible history.
3. Freeze the projection in a namespaced, durable per-attempt memo.
4. Issue an ephemeral one-use approval for freshly cloned message objects.
5. At `streamSimple`, consume the approval and verify object identity/order,
   content fingerprint, model identity, and durable provider session ID before
   calling the underlying adapter.

No approval marker is inserted into model context. A missing/throwing hook, a
cloned or modified replacement, or replay of a consumed approval prevents dispatch.
Other inference/deferred entry points are refused in guarded mode. Metadata methods
remain available. This is protection against accidental fail-open execution in the
pinned host, not a security boundary against arbitrary in-process extensions.

Approvals disappear on restart and must be recreated by preparation. Memos freeze
one attempt, not all future attempts. The current implementation stores the frozen
message JSON in each attempt memo; reducing that storage duplication is future
work. Provider-side continuation reuse is disabled so a previous server-side
history cannot implicitly replace the supplied projection.

Automatic compaction and harness provider-error retries are disabled. Overflow or
provider rejection fails the submission rather than silently sending raw history,
rolling back edits, or running a summarizer. SDK-internal transport retries, where
used by an adapter, still operate on the already approved request.

## Import/export journal and recovery

The conversation document `pi-freehand.context` holds the accepted revision,
working messages, consumed source-message count/hash and cutoff, last import
outcome, export identity/hash, and any pending export. It checkpoints on each
change with latest-only document history; audit entries contain hashes/counts,
not another copy of every message. Raw source-prefix checks reject unsupported
resets/compaction. Mid-history system changes and model switching are unsupported.

The bridge serializes its work and performs no filesystem I/O inside database
transaction callbacks:

1. Reconcile any pending export; inspect the existing file before replacing it.
2. Validate/import the candidate and append the immutable source suffix once.
3. Commit the revision and an export intent with previous/target file hashes.
4. Write and fsync a private temporary file, check the expected old hash, rename
   atomically, and fsync the directory.
5. Acknowledge the export in SQLite.

After a crash: target bytes are acknowledged; previous bytes (or a missing file)
are replaced from the committed intent. An edit bearing the new export identity
is retained and imported after acknowledgement. Other conflicts retain the file
and stop synchronization. Durable `afterTools` and `afterRun` child tasks perform
boundary exports. The host drains those tasks and checks final synchronization
before returning a successful final answer.

Only **foreground, serialized edits** are supported. Do not edit this file from
detached jobs or concurrent external processes. Hash checks detect changes around
export but are not an atomic filesystem compare-and-swap against arbitrary
writers. SQLite and the filesystem do not share a transaction. Use local POSIX
storage with fsync/rename support, not network filesystems.

For an unresolved export conflict, first inspect/save the file, then explicitly:

```bash
node dist/cli.js context-restore --session .sessions/editable-example
node dist/cli.js resume --session .sessions/editable-example
```

`context-restore` acquires the exclusive session lock, does not start scheduling or
call a provider, archives current file bytes, and restores the **currently accepted
working view**. It does not roll back an accepted revision or erase immutable
history. `resume` can continue unfinished work, but does not reopen an already
unanswered submission. For a terminal provider rejection, inspect the retained
revision and start a new session with a corrected task/context; automatic rollback
and failed-submission continuation are not implemented. For a symlink/oversize file,
manually preserve and move it aside before recovery.

## Verification and remaining gaps

Tests cover real Bash edits, immutable history retention, rejection diagnostics,
reopen idempotence, late steering, changed-export conflicts, explicit restoration,
opaque content and tool-pair validation, missing/mutating/cloning hooks, and one-use
approval replay. A loopback OpenAI Responses server verifies zero HTTP requests
when preparation fails and a valid request through the real adapter otherwise.

Child-process tests execute Bash and **SIGKILL** the process after intent commit,
after rename, and after acknowledgement. Reopening real SQLite resumes the durable
boundary task without replaying Bash or duplicating the imported history. These
tests use the lower-level Harness; they do not test session-lock expiry/takeover or
claim power-loss/filesystem durability on every platform. The host's existing
30-second stale-lock rules still apply after a hard crash.

Still outside this slice: the meter, adding/normalizing new images, automatic
provider-schema rejection rollback, interactive CLI follow-up input, provider/model
switching, detached context writers, cross-platform crash qualification, and paired
live-model effectiveness measurements. These features are not enabled retroactively in `editable`; see the
[new FreeHand layer and remaining parity limits](freehand-parity.md).
