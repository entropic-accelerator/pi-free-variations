# Live model tool calling

The project now has two **executable** profiles:

- `baseline`: Pi Durable's four coding tools and our short baseline prompt.
- `shell`: one real Bash tool and a minimal descriptive prompt. This is the execution layer toward FreeHand, **not** the complete FreeHand harness: editable context and the model-facing meter are still pending.

Neither is Experiment 001's request-only fixture. That fixture remains historical measurement input and is not used for live runs.

## First live check

1. Configure `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` in the terminal environment using your usual secret-management method. Do not put credentials in prompts, source files, or chat.
2. Build and inspect the installed provider catalog (no model request):

   ```bash
   npm run build
   node dist/cli.js models --provider openai
   # or: node dist/cli.js models --provider anthropic
   ```

   `configured` reports whether credentials are present, not whether the provider has accepted them. IDs come from the pinned Pi AI catalog; this is not an account-specific availability check.

3. Choose an accessible model and opt into a paid smoke run:

   ```bash
   npm run smoke:live -- --live --provider openai --model gpt-6-sol
   ```

   Substitute the provider/model you want. `--live` explicitly enables model requests **and unsandboxed shell execution**. There is no live fallback in `npm test`.

The smoke runner creates a fresh workspace containing a random `challenge.txt`. It asks the model to use Bash to compute its SHA-256 digest, write it to `answer.txt`, print it in the tool output, and return it in the final answer.

A pass requires all of these:

1. A committed assistant-issued Bash call.
2. A matching, successful tool result containing the correct digest, ordered after that call and before the final answer.
3. The correct digest in the output file.
4. The correct digest in the final assistant entry of a completed submission.

A final claim of success, a precreated answer file, or an unpaired tool result is not enough. This verifies a tool round trip, not general task-solving quality or the specific computation strategy the model chose.

## Limits and artifacts

- Three tool rounds; 180-second wall-clock deadline for the run; thinking off.
- Bash's default per-command timeout is 120 seconds. The model can select `timeout_s` from 1 to 86,400 seconds, but the smoke runner's overall deadline still closes its foreground work.
- These limits are **not a hard dollar/token cap**. Retries and an in-flight request can incur cost; the provider may charge for a response interrupted before usage was received.
- A new directory is generated under `.sessions/smoke-*/run/`. To select your own, pass `--out NEW_DIRECTORY` with an existing parent. Existing run directories are refused, never overwritten.
- `report.json`: verification checks, paired-entry IDs, usage, model/configuration, timeout/failure status.
- `transcript.json`: all committed conversation entries, including tool calls/results.
- `smoke-input.json`: task, expected digest, limits and configuration.
- `workspace/`: challenge and model-created answer.
- `session/session.sqlite`: durable state; `session/outputs/`: full decoded stdout/stderr logs.

On timeout or interruption, unfinished work is paused. Inspection for the report does **not** resume generation. A later manual `resume` is a separate action, may incur more cost, and does not inherit the smoke runner's wall-clock deadline or rewrite the original smoke report.

## Normal tasks with the shell profile

```bash
node dist/cli.js run \
  --profile shell --session .sessions/my-shell-task \
  --provider openai --model gpt-6-sol \
  --cwd /absolute/path/to/workspace --max-turns 10 \
  --prompt "Inspect the project and run its tests."

node dist/cli.js resume --session .sessions/my-shell-task
node dist/cli.js inspect --session .sessions/my-shell-task
node dist/cli.js transcript --session .sessions/my-shell-task
```

`run` and `resume` perform credential/model preflight. `inspect` and `transcript` do not need credentials and do not start scheduling; they acquire the session's exclusive writer lock and can perform storage recovery.

The shell profile uses explicit `bash -lc`, sequential tool execution, automatic compaction disabled, non-replay-safe calls, and a bounded model-facing output tail (40,000 UTF-8 bytes or 2,000 lines). Every executed command gets a full decoded output log and exit/error diagnostics. This is intentionally not yet FreeHand's exact head/tail truncation policy. Process-group cancellation is delegated to Pi's Node environment and tested on this macOS host; Linux validation is still pending.

**No sandbox or approval gate is provided.** A fresh working directory is not filesystem/network isolation. Commands inherit the host environment and permissions, including access to credentials. Login Bash may read shell startup files. Use a container or VM for untrusted tasks. Detached jobs remain outside durable process supervision.

## Validation status

- Offline tests execute real Bash, verify output/log bounds, invalid arguments, nonzero exit, timeout, sequential calls, and close/reopen without repeating side effects.
- An HTTP/SSE simulator exercises the **real OpenAI adapter**: streamed tool arguments → actual Bash execution → paired tool output in the next request → final answer. The simulator is not an LLM.
- Smoke-verifier tests reject answer-only claims and check timeout/failure reports.
- **A subsequent user-run paid shell smoke passed** with `openai/gpt-6.2-astra`: all four checks passed, with ordered call/result/final entries 12/14/16, 926 input and 87 output tokens, and an estimated $0.010888 cost. This is user-reported live evidence, not a paid call made by the development agent. It does not establish performance on the [Experiment 002 task pilot](experiment-002.md) or verify every profile. The agent environment still has no supported provider key; paid pilot results are not yet available.
