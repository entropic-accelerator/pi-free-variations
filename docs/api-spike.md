# Pi Durable integration spike

Tested against **Pi Durable 1.7.0** on 2026-12-08. The initial plan examined upstream 1.8.0; the local npm seven-day minimum release age excludes that release until December 10. Dependencies are pinned to the matching 1.7.0 family without overriding that policy.

> Update: the working `shell` profile and opt-in live smoke runner are now available.
> See [live tool calling](live-tool-calling.md). The complete FreeHand profile remains gated.

## Implemented slice

- ESM/strict TypeScript project, pinned dependencies, build/typecheck/test commands.
- Shared SQLite host and explicitly configured baseline profile.
- `run`, `resume`, and `inspect` CLI commands, OpenAI and Anthropic provider registration.
- Versioned run manifest in a durable conversation document. It records configuration, prompt hash, dependency/profile version, tool names, retry and compaction policies.
- Admission and the submission recovery pointer in **one transaction**. Repeated identical inputs return the existing submission; changed inputs/configuration are refused.
- One input per session for now; use a new session for a different task. Interactive follow-up inputs are not implemented.
- Canonical-path writer lock using `proper-lockfile`, with a 10-second heartbeat and 30-second stale interval. Compromised locks use the library's fail-stop behavior.
- Close pauses unfinished work; resume waits on the stored submission. Final-answer reads use committed entries, and `waitForIdle` drains post-run tasks before shutdown.

`inspect` acquires the same exclusive lock and opens the durable runtime without starting scheduling. It is an offline inspection command, **not** a concurrent/read-only viewer; opening storage may perform recovery.

## Verified public API behavior

Executable checks live in `tests/durable-api.test.ts` and `tests/host.test.ts`.

| Question | Finding |
| --- | --- |
| Can extension selection exclude unrelated installed prompts/tools? | Yes. Exact per-conversation selection yields only the requested tool and section. |
| Can committed custom state replace a request without editing history? | Yes. `beforeRequest` can read a custom document and replace messages; original entries remain intact. |
| Does a thrown context hook stop the request? | **No.** Pi reports the extension error, skips the hook, and calls the provider with the original messages. A regression test deliberately records this behavior. |
| Can the host recover the prepared request cutoff? | Yes. A hook can use a host-bound `harness.getTask(api.taskId, context)`, narrow the public `GenerationCheckpoint` to `request`, and use its `cutoff`. This avoids reading beyond the prepared context when a steer arrives. No internal package import is needed. |
| Can a hook durably freeze its choice? | Yes. `api.memo()` is first-write-wins; use a namespaced key including the request attempt, not one value for the whole generation task. |
| Can boundary tasks transact before the next generation? | Yes. `afterTools` can return `hookTask()` children that update documents in a terminal commit before another model request. |
| Does submission settlement mean finalization tasks finished? | No. `afterRun` can still be running. The host explicitly waits for conversation idle. |
| Does disabling compaction cover overflow? | Yes in 1.7.0. Both the threshold and overflow tests make one request and no compaction; an overflow settles unanswered. |
| Does reopen duplicate admitted user input? | No. Admission/recovery metadata survives SQLite reopen and the original submission is reacquired. |
| Is interrupted Bash replayed? | No, using the built-in tool's default policy. A close during an executing command, followed by reopen, yields an interrupted result rather than repeating its filesystem side effect. |

## Editable-context slice implemented

The experimental `editable` profile now adds a mandatory dispatch guard and durable
working-context import/export to Bash. See [format, recovery, and limitations](editable-context.md).
The original finding above still holds: hooks alone fail open. A one-use,
identity/content/session-bound approval is now checked at the `Models` dispatch
boundary, with regression tests proving no provider call on preparation failure.

Implemented and tested: cutoff/attempt-bound preparation, durable attempt memos,
text/history edits without mutating entries, paired tool validation, rejection
archives/diagnostics, import-before-append, intent/rename/ack recovery, late steering,
explicit offline archive-and-restore, and draining final exports. Real child-process
SIGKILL tests cover all three export checkpoints with SQLite and a durable boundary
task. A loopback HTTP test exercises the real OpenAI adapter; it is not a live LLM.

## FreeHand core layer implemented

`--profile freehand` now builds on that bridge with an idempotent working-context
meter, new inline image decoding/fitting through Pi's public Photon API,
40,000-character head/tail Bash output, and one conservative provider-rejection
rollback per session. A rollback intent is exported before continuation admission;
the admission and recovery pointer commit together. Failed submissions/usage remain
immutable. Resume follows the continuation without duplicating user input.

SIGKILL cases now also cover metered boundaries and rollback export intents. A
loopback OpenAI adapter test transmits an image, receives HTTP 400 content validation,
and verifies the restored request and paired tool result. These are credential-free
transport/runtime tests, not paid model-quality tests.

See [the parity table and operational limits](freehand-parity.md). The port is not
an implementation of the entire upstream interactive CLI or its broad repair/retry
policies. One input per session, normalized guarded history, foreground edits and
explicit failures remain intentional limits. In-flight provider interruption and
billing remain ambiguous; retries are not exactly-once.

## Operational caveats

- The writer lock is for cooperative local processes on a local filesystem. Its stale timeout is not distributed fencing; do not use sessions on network filesystems or suspend a writer while another process attempts takeover.
- After SIGKILL, wait at least 30 seconds after the last heartbeat before retrying. Never delete a live writer's lock. A stopped/suspended writer should be terminated before takeover.
- A shell side effect can happen before its result is committed. Non-replay avoids automatic duplication; it does not roll the side effect back or prove whether it happened.
- Provider requests interrupted after transmission may be billed even when no response usage was committed.
- No filesystem sandbox or approval mechanism is provided.
