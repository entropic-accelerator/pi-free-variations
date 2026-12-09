# Phase 1: FreeHand on Pi Durable

> Implementation status: the baseline host, executable Bash-only `shell` profile,
> and opt-in [live tool-calling smoke runner](live-tool-calling.md) are available.
> See [API spike findings](api-spike.md) for verified behavior, the 1.7.0 dependency pin,
> and remaining gates before enabling the FreeHand profile.

## Goal and scope

Implement the FreeHand ReAct harness **inside Pi Durable**, not a second agent loop around it. Keep decisions about strategy, shell commands, and context with the model; let Pi Durable own submissions, generation, tool execution, transactions, recovery, and usage accounting.

This phase delivers two runnable profiles sharing one host:

1. **Baseline:** an explicitly documented, ordinary Pi Durable coding-agent configuration.
2. **FreeHand:** a small runtime prompt, one Bash tool, model-managed context, and a per-turn meter.

The baseline supports comparison; the FreeHand profile is the main implementation. RLM, a REPL, code mode, recursive inference, and externalized-context retrieval are out of scope. Also defer a TUI/web app, gateways, explicit subagent tools, cross-session memory APIs, automatic reviewers, and custom continuation policies. An answer without tool calls ends the run using Pi Durable's existing behavior.

This is a FreeHand-inspired port, not byte-for-byte compatibility with FreeHand's Python session files or provider-native message formats. Record intentional differences for experiments.

## Findings from the project and upstream

- `README.md` describes the three experimental architectures; `docs/reference.md` maps FreeHand capabilities to Pi Durable extension points. Not every listed extension point is necessary for phase 1.
- `src/`, `tests/`, and `experiments/` are empty. There is no implemented runtime or working test command.
- The project currently declares `@earendil-works/pi-coding-agent` 1.7.x, TypeScript, and Node types as dev dependencies. It does **not** declare Pi Durable. A coding-agent CLI extension is not the integration target.
- Pi Durable 1.8.0 was available from npm when checked. Its upstream package requires Node >=22.19.0 and is ESM. Pin a compatible dependency set; its API is explicitly experimental.
- Pi Durable already supplies the ReAct loop, immutable entries, conversation documents, persisted task checkpoints, request IDs, SQLite storage, model adapters, and usage accounting.
- FreeHand's core includes editable context, not merely a short prompt and a Bash-only tool list. Its runtime adopts edits to the previously exported history and then appends the current turn's new messages/results.
- Pi Durable's `beforeRequest` replaces messages for **one request only**. It does not rewrite history or automatically persist the replacement.
- `HookApi` offers committed reads and task memos, not a general transaction method. State changes need host-owned conversation commits or durable tasks, not a fictitious `api.commit()` call.
- Hook exceptions are generally reported and skipped. Throwing from `beforeRequest` is **not** a reliable way to stop an unprojected request.
- Arbitrary Bash is not replay-safe. Pi Durable's default interrupted-tool behavior is appropriate: retain committed output, report interruption, and let the model decide what to do next.

## Architecture

```text
CLI / headless runner
  └─ shared session host: configuration, model, storage, ownership lock
       └─ Pi Durable Harness
            ├─ baseline profile: CodingTools + explicit baseline prompt
            └─ freehand profile: FreeHand extension
                 ├─ runtime prompt section
                 ├─ bash tool
                 ├─ context projection bridge
                 └─ turn meter

Durable storage                         Model-accessible session directory
  immutable conversation entries         transcript.json (editable working view)
  FreeHand context revisions             outputs/ (complete command logs)
  context import/export checkpoints      artifacts/ (optional model-created notes)
  Pi usage + FreeHand meter metadata
```

Use SQLite for runnable sessions and `MemoryStorage` for fast tests. The CLI must enforce one writer per session: SQLite's database locking is not a substitute for Pi Durable's single-writer requirement. A resumed session must retain its original profile and configuration unless the host explicitly migrates it.

The working directory and session directory are explicit, absolute paths. Do not silently load coding-agent prompts, skills, AGENTS.md, MCP tools, or unrelated installed extensions into the FreeHand profile. Use exact extension/tool selections rather than registry defaults.

### Baseline definition

Pi Durable is a library, not one canonical prompted agent. Define the baseline reproducibly: built-in `CodingTools` (`read`, `write`, `edit`, `bash`), a checked-in short coding-assistant prompt, and explicitly recorded standard compaction/settings. Do not label it equivalent to the full Pi coding-agent CLI.

Both profiles use the same provider, model, thinking level, task input, workspace snapshot, and external experiment limits. Prompt, toolset, and context policy are the intentional differences. Record shell timeout/output differences rather than hiding them.

## FreeHand behavior

### 1. Minimal prompt and one tool

Use `defineExtension()` with a single descriptive `section(..., { tag: false })`, approximately the size of FreeHand's upstream runtime prompt. Describe only:

- the loop and the model's freedom to choose its approach;
- Bash, working directory, timeout behavior, and detached jobs;
- the editable context path and its actual supported format;
- the meter and the fact that a response without tools finishes the run.

No planning requirements, progress-update rules, completion reminders, or automatic review loops. Snapshot-test the **whole effective request**, including tool descriptions and system entries, not just the prompt source file. If upstream prompt text is copied, preserve its MIT attribution.

### 2. Bash semantics

Implement a `defineTool()` named `bash`, preferably reusing Pi Durable's environment/process facilities after checking their behavior:

- `command: string`, optional positive integer `timeout_s`; default 120 seconds, configurable by the host.
- Explicit `bash -lc`, in the configured working directory.
- Combined stdout/stderr and exit status; preserve useful partial output on timeout, abort, and interruption.
- Kill the foreground process group on timeout/cancellation, not merely the immediate shell. Test this on macOS and Linux.
- Permit model-chosen detached commands with redirected logs; do not add a job-management tool or polling loop.
- Bounded model-facing output with an explicit truncation notice and full output saved under the session directory. Match FreeHand's 40,000-character head/tail policy where practical; record any deviation from it.
- **Do not declare `replay: "safe"`.** Commands may have already changed the filesystem or external systems before a crash.

Use sequential tool execution for FreeHand, as upstream executes multiple calls in order. This also gives transcript edits a predictable ordering. Timeout numbers remain model-controlled within platform-valid bounds, not an arbitrary short harness cap.

Detached jobs are not durable tasks. A hard host crash may leave a process alive; reopen must not blindly rerun it or kill a reused PID. Stronger process supervision is a separate feature.

### 3. Model-managed context: two distinct histories

**Immutable history:** Pi Durable's entries remain the record of what actually occurred. Never delete or edit entries to implement compaction.

**Working context:** a versioned, durable projection of what the model should receive next. The model can remove, summarize, and reorder prior content by editing `transcript.json` through Bash. Removing a message must not cause it to reappear on the next turn or after reopening the session.

Use a versioned JSON envelope with editable `messages` in Pi AI's normalized message format and host-owned synchronization metadata (base revision/export ID). This avoids implementing a different editing protocol for every provider. Document the intentional difference from FreeHand's provider-native `items` format. Keep protocol envelopes valid while allowing text/history edits; reasoning signatures and tool IDs are not arbitrary text.

Define a conversation document, provisionally `freehand.context`, holding:

- schema version and current context revision;
- accepted projected messages (or immutable references to revision payloads);
- the immutable-entry boundary already incorporated;
- export ID, base revision, and exact exported-byte hash;
- last applied edit hash and diagnostic/import outcome;
- last-known-good context revision and any pending provider-validation revision.

Choose document checkpointing/history policy deliberately so repeated context rewrites do not create unbounded patch replay. Preserve an audit record of accepted revisions without copying every full request into every entry.

#### Synchronization protocol

1. Initialize the context from committed entries and export it before the model's first tool call.
2. At a turn boundary, read any candidate file edit **before** replacing the file. Compare its export metadata and bytes with the durable export record.
3. Validate the candidate's schema and protocol structure: supported roles/content, images, tool-call/result pairing, duplicate IDs, required fields, and host-owned metadata. This is transport validation, not a policy about what the model ought to remember.
4. Replace the exported historical prefix with the candidate; append newly committed entries after the export boundary exactly once. In particular, retain the assistant/tool round that performed the edit and newly admitted user input.
5. Commit the accepted revision, consumed-entry boundary, and edit/import identity atomically. Reject stale or malformed edits with a short factual diagnostic and retain the last valid projection; do not silently discard them.
6. Project the committed revision into the next request through `GenerationTask.beforeRequest`. Freeze the selected context per request attempt with a durable memo/reference, so retries do not unpredictably reread a changing file.
7. Export the updated working view using a temporary file and atomic rename. Coordinate this with a durable export intent/completion record so a crash before or after rename can be reconciled without losing a newer edit or importing the same one twice.

The filesystem and SQLite do not share a transaction. Treat `transcript.json` as an editable interchange file, **not** the source of truth for task recovery. On reopen, inspect an existing file before regenerating it. Missing files can be reconstructed; corrupt or conflicting edits must be preserved for diagnosis.

Use a durable boundary task requested by `afterTools` for synchronization and meter updates after tool rounds. Handle final-answer exports through `afterRun` (noting that submissions are already settled at that hook), and initial/new user input before request preparation. The host must drain required export work before closing after a final answer. Hooks should delegate to a shared bridge service; avoid transaction callbacks that perform filesystem or network I/O.

The bridge must respect the generation's **prepared request boundary**, not indiscriminately include the newest entries visible to a hook. `beforeRequest` exposes messages but not that cutoff directly; establish a supported mapping or a narrow upstream API addition in the integration spike below. Test queued input/steering rather than assuming timing makes it safe.

Keep the host's minimal runtime configuration separate from editable message history. This is a documented deviation from unrestricted provider-native editing, not a security boundary: Bash still has the user's permissions.

#### Invalid edits and provider errors

- Local JSON/protocol errors: retain the committed valid view and expose one concise diagnostic; no automatic summarization.
- Provider content-schema rejection attributable to a pending edit: aim for one durable rollback to the last-known-good view, retaining all new turn entries. Do not treat auth failures, rate limits, or unrelated provider failures as evidence the edit was bad.
- Verify whether the public generation hooks can implement that bounded rollback. If not, first ship an explicit failed submission with the rejected revision preserved and a host recovery command; list automatic rollback as a fidelity gap rather than claiming parity.
- Bridge failure must not silently send the full immutable transcript, resurrecting removed context. Because throwing hooks are skipped, establish a reliable stop/failure path in the spike; this is a release gate.
- Disable automatic compaction on the FreeHand conversation with `compaction: { enabled: false }`. Test threshold **and overflow** paths. If the model fills its context, surface the error; do not quietly invoke a summarizer.

Support text and normalized image parts in the first complete profile, using Pi's image utilities where useful. Do not promise an `input_image` edit format unless it is actually supported. Provider switching and arbitrary editing of opaque reasoning blocks can remain unsupported initially, with explicit validation errors.

### 4. Meter without guidance

Append one short factual meter line after each completed model turn (including a final-answer turn), and expose it to subsequent requests:

```text
[harness] turn N | context EST / WINDOW | in INPUT (cached CACHED) out OUTPUT | $COST | elapsed TIME
```

Use `pi.usage` for cumulative billing/usage, including failed attempts where reported. Persist session start time, completed-turn identities, and meter emission IDs in a small `freehand.meter` document. Do not increment counters or append duplicate lines when a task/hook reruns.

Distinguish request-reported token counts from an estimate of the next edited context. Never report raw immutable-history size as the effective model context. Unknown price/context-window values remain unknown, not zero. Keep changing meter text out of the static system section to avoid needless prompt-cache invalidation.

Host telemetry and the model-facing meter are separate. Export experiment metrics without injecting debug traces or durability internals into the model's context.

## Implementation sequence and acceptance gates

### Milestone 0 — Project setup and API spike

- Convert to ESM; add a strict TypeScript configuration, build/typecheck/test commands, and `.gitignore` for dependencies, build output, secrets, and generated session/experiment data.
- Add pinned runtime dependencies for Pi Durable, Pi AI, Chord, and Pi Schema; keep compiler/test packages in dev dependencies. Remove `pi-coding-agent` unless a concrete host use requires it.
- Use Pi's faux provider to prove: exact extension selection, Bash-only request, context replacement, committed custom state, reopen/resume, and no automatic compaction.
- Prove prepared-request boundary handling, a fail-closed projection-error path, hook/task deduplication, and required export completion before shutdown.
- Check bounded provider-rejection rollback and image normalization. Record unsupported behavior explicitly.
- Prefer public extensions and a host bridge. If a blocking guarantee requires a core change, propose the smallest Pi Durable change rather than copying its generation loop.

**Gate:** tests demonstrate the context bridge can be integrated safely before building its complete file protocol. Do not assume the reference document's hook names imply transactional semantics they do not have.

### Milestone 1 — Shared host and baseline

- Open/close SQLite, acquire a writer lock, register provider/model and `NodeExecutionEnv`, create/reopen the root conversation, and persist a run manifest.
- Headless `run`, `resume`, and inspection commands; persist/reuse submission IDs and request IDs so resume does not submit the prompt again.
- Implement the defined baseline profile with built-in tools and normal compaction.
- Render only committed progress/results; final answer on stdout and activity/meter on stderr. Handle SIGINT through Harness cancellation/close.

**Gate:** a scripted multi-turn task finishes; restart resumes pending work without duplicating user input. Profile/configuration mismatches on resume are rejected.

### Milestone 2 — Minimal FreeHand execution

- Register only the FreeHand runtime section and Bash tool.
- Implement timeout, process-group cancellation, bounded output, full logs, sequential execution, and non-replay-safe recovery.
- Disable automatic compaction; retain the existing final-answer termination behavior.

**Gate:** inspect actual requests to verify one tool and no inherited guidance; execute a small filesystem coding task. This milestone alone is **not** a complete FreeHand implementation.

### Milestone 3 — Durable editable context and meter

- Implement the projection document, edit validation, delta merge, import/export recovery, and attempt-specific projection.
- Add boundary tasks and idempotent meter updates, including final-answer export/draining.
- Support images in the documented normalized format and diagnose invalid edits.

**Gate:** a faux model edits out a large earlier result via Bash, retains the edit-making round, sees a smaller next request, and still sees the edited context after reopen. The original history remains available to inspection, with no duplicate meter lines.

### Milestone 4 — Crash tests and comparison runner

- Subprocess crash tests at import commit, export rename, model request, Bash execution, tool-result commit, and meter update boundaries.
- Reject concurrent writers; test missing/corrupt/stale files, queued input, multiple tool calls, invalid tool pairs, provider failures, and context overflow with compaction disabled.
- A command that appends a unique marker and then crashes the host must not be automatically executed twice. Document the ambiguity of uncommitted external effects.
- Run baseline and FreeHand against the same small task set in isolated workspace copies; score using deterministic tests where possible.
- Export JSONL metrics: configuration/version hashes, success, wall time, model requests, tool calls, tokens/cache/cost, context sizes, edits, interruptions, and resumes. Keep unavailable metrics explicit.

**Gate:** both profiles complete the same smoke-task suite; the FreeHand profile passes context-edit and recovery tests. Small smoke runs establish functionality, not performance superiority.

## Proposed source layout

```text
src/
  cli.ts                    # headless commands and committed output
  config.ts                 # validated configuration + immutable run manifest
  host.ts                   # storage, writer ownership, provider, session lifecycle
  profiles/baseline.ts
  freehand/
    extension.ts
    prompt.ts
    bash.ts
    context-schema.ts
    context-store.ts        # durable revisions and transaction operations
    context-files.ts        # atomic exports, candidate reads, reconciliation
    context-bridge.ts       # turn/request integration
    meter.ts
    tasks.ts                # durable turn-boundary work
experiments/
  run.ts                    # paired task runner and machine-readable results
  tasks/                    # small reproducible fixtures
tests/                      # organized by the milestones above
```

Names and exact splitting can change after the spike; avoid building a generic future RLM abstraction now. Share only the host, configuration, and experiment reporting that both current profiles need.

## Operational boundaries

- Local shell execution is unsandboxed and has the user's permissions. Use an externally provisioned container/VM for untrusted tasks; do not imply that transactions provide isolation or approvals.
- Durable state does not make shell side effects exactly-once, preserve every uncommitted output chunk, or prevent repeated provider billing after a lost response.
- Context removal means removal from future model requests, **not deletion from disk**. Immutable history, revision records, output logs, and backups may still contain the content.
- No new persistent-memory or subagent tool is required. The model can create ordinary notes/files through Bash; integrated recursive conversations are deferred.

## Sources and reproducibility

Reviewed 2026-12-08:

- Local `README.md` and `docs/reference.md`.
- [Pi Durable README](https://github.com/earendil-works/pi/blob/7ff3efdaef24c2b9742bf13e3752b5cebfbd7e1b/packages/durable/README.md), especially extensions, tools, hooks, compaction, documents, storage, and recovery.
- Pi Durable source `src/harness/generation.ts`, `src/harness/types.ts`, and `src/tools/bash.ts`, plus examples 14 (system prompt), 16 (coding tools), and 31 (transcript), at that same commit.
- [FreeHand README](https://github.com/microsoft/FreeHand/blob/7c8013e2336638d87c8cbb46d8897c3ddb83b8c8/README.md), [`prompt.md`](https://github.com/microsoft/FreeHand/blob/7c8013e2336638d87c8cbb46d8897c3ddb83b8c8/src/freehand/prompt.md), and [`runtime/agent.py`](https://github.com/microsoft/FreeHand/blob/7c8013e2336638d87c8cbb46d8897c3ddb83b8c8/src/freehand/runtime/agent.py).
- npm metadata for `@earendil-works/pi-durable` 1.8.0; installed API behavior still needs verification in Milestone 0.

The first implementation slice should be **Milestone 0 followed by the shared baseline host**, then the FreeHand execution profile and context bridge. No RLM/REPL work is needed to validate this architecture.
