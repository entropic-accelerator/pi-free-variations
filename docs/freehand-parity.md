# FreeHand-style core profile: behavior and parity limits

`--profile freehand` layers the meter, new-image input, head/tail shell output,
and bounded provider-rejection rollback onto `editable`. Earlier profiles retain
their existing behavior and configuration hashes; existing sessions do not upgrade
implicitly. Create a new session to use this layer.

```bash
npm run check
node dist/cli.js run --profile freehand \
  --session .sessions/freehand-example \
  --provider openai --model YOUR_CATALOG_MODEL \
  --cwd /absolute/path/to/workspace \
  --prompt "Your task"
```

This is a functional port of the minimalist **core loop**, not a reproduction of
the upstream CLI or a claim of exact behavioral parity. The RLM/REPL work remains
out of scope. No live/paid model requests were made for this implementation.

## What the agent receives

- One Bash tool, sequential execution, a login shell, model-controlled timeout,
  process-group cancellation, and session-owned full output logs.
- Runtime instructions describing only the loop, supported context/image format,
  meter, and recovery semantics. No planning rules, completion reminders, reviewer,
  memory tool, or subagent scaffolding.
- `SESSION/transcript.json`: normalized Pi AI working history, separate from the
  immutable SQLite record. Pruning is durable; the editing round is appended once.
- A mandatory one-use dispatch guard. A failed preparation never falls back to the
  raw transcript. Automatic compaction and provider-side continuation reuse remain
  disabled.

See [editable context](editable-context.md) for the envelope, synchronization
journal, local validation, writer restrictions, and offline `context-restore`.

## Meter

After each successfully completed model turn (a tool round or final answer), one
line is committed into working history and a separate immutable meter entry:

```text
[harness] turn 2 | context ~4231 / 200000 tokens | total in 8012 (cached 6000) out 514 | ~$0.023100 | 8.4s elapsed
```

- **Context** describes the edited working view, including host instructions/tools,
  the completed response and tool results, but before adding that meter line.
  It is a heuristic: Unicode text/JSON characters divided by four, plus 1,600 per
  image. Encoded bytes in image parts, opaque signatures, usage metadata, and removed raw
  history are not treated as ordinary context text. It is not an exact tokenizer
  or a reservation of output space.
- **Input/cached/output** come from the conversation's durable `pi.usage` ledger.
  Input includes cache reads/writes; `cached` is the cache-read subset. Reported
  usage of failed attempts contributes to later totals. Calls lost before usage
  commits, and provider/SDK retries that report no usage, cannot be counted.
- **Cost** is `~$` when catalog-estimated, `$` when the aggregate is provider-reported,
  and `cost unknown` when pricing cannot be established. All-zero catalog rates are
  conservatively treated as unknown unless the provider establishes the total.
- **Elapsed time** starts with the first durable request preparation, survives
  reopen, and includes downtime. Unknown model windows display `?`.

Meter state and context append are committed atomically, keyed by assistant entry
ID. Replayed boundary tasks do not duplicate lines. The line lives outside the
static system prompt and is editable/removable like other working-history text;
removing it does not remove the immutable accounting. CLI stderr notifications are
best effort, not exactly-once across process death. `inspect` includes durable meter
records. Terminal failed/aborted attempts do not get their own turn line; their
reported usage remains in `inspect` and in subsequent successful-turn totals.

## Adding an image

Use Bash to encode a local image and append a user message to the existing envelope:

```js
const fs = require('node:fs');
const path = '/absolute/session/path/transcript.json';
const doc = JSON.parse(fs.readFileSync(path, 'utf8'));
doc.messages.push({
  role: 'user',
  timestamp: Date.now(),
  content: [
    { type: 'text', text: 'Screenshot to inspect' },
    { type: 'image', mimeType: 'image/png',
      data: fs.readFileSync('screenshot.png').toString('base64') }
  ]
});
fs.writeFileSync(path, JSON.stringify(doc));
```

New images are allowed only in user content, with `type`, `data`, and `mimeType`.
The host never fetches image URLs or reads paths from context JSON. Each new image
must have canonical base64 of at most 8 MiB; the entire file is still limited to
16 MiB. Text-only models reject image additions locally.

Pi's public Photon processor decodes and orients the bytes, checks their actual
format, and fits them to the selected model's advertised image limits (default
2,000×2,000 pixels / 4.5 MiB base64). BMP is converted; oversize supported images
are resized/re-encoded. Conversion/resize notes accompany the image. Existing
accepted opaque parts are preserved rather than repeatedly recompressed.

Invalid image data rejects and archives the **whole candidate edit**, retaining
the previous working view and adding a diagnostic. Encoding limits do not bound
decoded memory; image processing runs in Pi's worker where available and is not a
sandbox for hostile decompression bombs. Images are input, not image generation.

## Bash output

For normally completed or timed-out commands, the FreeHand profile retains up to
40,000 Unicode code points: the first and last 20,000 when truncated, plus an omitted
count and full-log path. A bounded streaming collector avoids buffering the entire
command output. This matches upstream's character-based head/tail policy rather
than the earlier profiles' 40,000-byte / 2,000-line tail.

A command interrupted by host death can only expose the durable partial output Pi
retained (bounded tail, up to 180,000 bytes / 45,000 lines for this profile). It is
not rerun to reconstruct the head. Full logs may contain later output that never
became a committed tool result. Detached jobs remain outside durable supervision.

## One provider-rejection rollback

An accepted file edit remains **pending provider validation** until a later
successful response actually used it. The edit-performing response, including a
replayed boundary after a crash, cannot validate the edit it just produced.

The bridge retains the preceding accepted working prefix and its consumed-source
boundary. On an attributable rejection:

1. Wait for the failed run to settle and drain.
2. Require an outstanding edit and a content-specific rejection. HTTP 400/422 alone
   is insufficient. Known input/content, image/signature, or tool-pair validation
   errors qualify; authentication, rate limits, quota, network failures, context
   overflow, model settings and tool-definition errors do not.
3. Archive the rejected export. If the file changed since dispatch, retain it and
   stop rather than overwrite an unsent edit.
4. Commit the restored prefix **plus every newer raw turn**, a factual note, and a
   recovery/export intent. Reconcile the file before starting another request.
5. Admit a Pi `continue` submission and save its recovery pointer in one transaction.
   This creates no duplicate user input. Resume follows that pointer.

There is **one automatic rollback budget per session**, not an unlimited repair
loop. A second rejection fails. The original submission remains `unanswered` in
immutable storage; a successful continuation supplies the logical task's answer.
`inspect.recovery` exposes the relationship. The failed entry and reported usage
are retained. A recovery intent interrupted before admission is completed on
resume without another rollback. A provider request interrupted after admission
can still become unanswered under Pi's retry-disabled policy; exactly-once model
billing is not promised.

This classifier is intentionally narrower than upstream's blanket HTTP 400 rule.
It can miss provider-specific errors rather than risk undoing edits for an unrelated
failure. `context-restore` is still a file-conflict repair command, not a manual
provider rollback or a reset of the one-recovery budget. `--max-turns` is a Pi run
limit; the recovery continuation starts a new run, not a hard session cost cap.

## Parity table and deliberate differences

Reference inspected: upstream FreeHand commit
[`7c8013e`](https://github.com/microsoft/FreeHand/blob/7c8013e2336638d87c8cbb46d8897c3ddb83b8c8/src/freehand/runtime/agent.py)
and the project's original implementation plan. This does not redefine or rerun
Experiment 001, which measures its own published-release fixtures.

| Core behavior | This port |
| --- | --- |
| Minimal ReAct loop, Bash-only | Implemented |
| Sequential commands, timeout, detached commands and logs | Implemented; detached processes are not durable |
| Character-based head/tail output | Implemented for completed/timed-out calls |
| Self-edited context that stays pruned | Implemented with immutable raw history and journaled projection |
| Add images through the transcript | Implemented in normalized inline format, with decoding/fitting |
| Context/usage/cost/time feedback | Implemented; explicitly heuristic context and catalog-estimated cost |
| Invalid local edit fallback | Implemented with archived candidate and diagnostic |
| Provider rejects an edit | One durable, conservative rollback + continuation per session |
| Fail-closed request preparation | Mandatory host dispatch guard, stronger than throwing hooks |

Not literal upstream parity:

- History is normalized and validated; system/tool definitions and opaque provider
  metadata are not freely editable. Model/provider switching and positional system
  changes remain unsupported.
- The host owns one input per session. Upstream interactive terminal/browser flows,
  multi-process coordination, image UI helpers and `/context` commands are not
  implemented. External/detached context writers are unsupported.
- Upstream's broad fallback repairs, generic retry/backoff, automatic removal of
  bad images/reasoning, empty-answer retries, and special output-limit continuation
  are not copied. Pi's final-answer semantics remain: a `length` response without
  tool calls can end the run. Compaction remains disabled rather than copying
  upstream's optional summarizer.
- The prompt, meter estimator and recovery policy are functionally analogous, not
  byte-for-byte copies. The meter counts successful completed turns rather than
  every failed call attempt.
- Immutable history, checkpoints and logs retain removed material on disk. Context
  pruning is not secure deletion. Bash has the user's filesystem/network permissions.

## Verification

Deterministic tests cover actual Bash editing, image decoding/conversion, invalid
image fallback, Unicode head/tail output, cumulative usage (including a failed
attempt), unknown pricing, prompt/tool isolation, first-request snapshot, meter
idempotence, and rollback success/failure/exclusions/reopen.

Nine child-process SIGKILL cases cover intent, rename and acknowledgement for the
editable boundary, metered boundary, and provider-rollback export. They use real
SQLite and durable tasks, not host-lock takeover or simulated power loss.

A loopback HTTP/SSE test uses the **real OpenAI Responses adapter** to transmit the
normalized image and meter, receive a real HTTP 400 content rejection, and send
the restored history with its paired tool result. This is a transport test, not
proof that a live model will choose effective edits. Paid cross-provider task and
quality comparisons, and broader platform crash qualification, remain unverified.
