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

## Remaining release gates for the FreeHand profile

**FreeHand is deliberately not exposed as a CLI profile yet.** A minimal prompt plus Bash without durable editable context would not implement the planned harness.

1. Establish a **mandatory request guard** that refuses provider dispatch when context preparation fails. Throwing from a hook cannot provide this. Investigate a host/provider adapter guard tied to the prepared request; if that cannot be made reliable across retries/reopen, propose a narrow required-hook failure policy upstream. Do not fall back to full history or send an empty/synthetic request silently.
2. Implement the durable context revision and import/export protocol, including stale edits, queued inputs, tool-pair validation, and recovery around filesystem rename versus SQLite commit.
3. Verify boundary-task deduplication and attempt memo selection under actual process termination, not just clean close/reopen.
4. Implement and test image normalization and bounded provider rejection recovery, or document their limitations explicitly.
5. Complete FreeHand output-policy parity and the meter. The executable `shell` profile now supplies `timeout_s`, explicit login Bash, process-group handling and session-owned full logs; its bounded tail differs from upstream FreeHand's head/tail truncation. The baseline continues to use Pi's built-in shell contract.

The tests are deterministic and use Pi's faux provider; no paid model requests were made. They validate integration, not model quality or benchmark superiority. Full SIGKILL/fault-injection, cross-platform process handling, and paired experiments remain later milestones.

## Operational caveats

- The writer lock is for cooperative local processes on a local filesystem. Its stale timeout is not distributed fencing; do not use sessions on network filesystems or suspend a writer while another process attempts takeover.
- After SIGKILL, wait at least 30 seconds after the last heartbeat before retrying. Never delete a live writer's lock. A stopped/suspended writer should be terminated before takeover.
- A shell side effect can happen before its result is committed. Non-replay avoids automatic duplication; it does not roll the side effect back or prove whether it happened.
- Provider requests interrupted after transmission may be billed even when no response usage was committed.
- No filesystem sandbox or approval mechanism is provided.
