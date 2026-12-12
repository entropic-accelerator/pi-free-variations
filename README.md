# Pi FreeHand

For the separate local native-session preview (historical views, fork options, transcript pages and windows, input, continue, resume, reset, configuration and explicit compaction), see [Native host and CLI](docs/native-host-cli.md). It is not enabled by the default profile.


An implementation of [FreeHand](https://github.com/microsoft/FreeHand) with Pi Durable.

Why? FreeHand implements cognitive minimalism, meaning it eliminates as much LLM guidance as possible. Pi Durable offers runtime guarantees. It is operationally complex, but lives at the runtime layer and does not infect model context. Therefore, it is worthwhile to evaluate a cognitively minimalist harness running on with durable runtime guarantees.

Pi Durable and FreeHand both run the agent with a ReAct loop. I'm curious on how using [RLM](https://arxiv.org/abs/2512.24601) for inference compares as an alternative to ReAct.

Experiments compare three architectures:

1. Baseline is a standard Pi Durable implementation.
2. Freehand extension is the minimal Freehand harness implemented with Pi Durable transactions.
3. RLM extension is Pi Durable using a programmatic REPL instead of Bash with externalized context.

## Implementation plan

See [Phase 1: FreeHand on Pi Durable](docs/implementation-plan.md) for the baseline and FreeHand implementation plan. The RLM/REPL approach is deferred to a later phase.

## Current implementation

The shared durable host runs **baseline** (four coding tools), **shell** (one real
Bash tool), and experimental **editable** (Bash plus durable editable context and a
mandatory request guard). **freehand** adds a durable meter, new-image input,
character-based head/tail output, and one edit-specific provider-rejection rollback.
It implements the minimalist core, not the entire upstream CLI. See
[FreeHand behavior and parity limits](docs/freehand-parity.md),
[editable context and recovery](docs/editable-context.md), and [integration findings](docs/api-spike.md).

Requires Node.js **22.19.0 or newer** (built-in SQLite). Dependencies are pinned to
Pi Durable 1.7.0; the library's API is experimental.

```bash
npm ci
npm run check        # strict typecheck, deterministic tests, and build
node dist/cli.js --help
```

### Run a task

Set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` for the selected provider. Choose a model
ID supported by that provider's Pi catalog; credentials are never stored in the run manifest.

```bash
node dist/cli.js run \
  --session .sessions/example \
  --provider openai --model gpt-6-sol \
  --cwd /absolute/path/to/workspace \
  --prompt "Inspect this project and explain how its tests run."

node dist/cli.js resume --session .sessions/example
node dist/cli.js inspect --session .sessions/example
```

Optional run flags: `--thinking high`, `--max-turns 50`, `--request-id task-123`,
and `--profile baseline`, `--profile shell`, `--profile editable`, or `--profile freehand`. Defaults are thinking off, no turn limit, and request ID
`initial`. The baseline uses Pi's `read`, `write`, `edit`, and `bash` tools with
normal automatic compaction and a checked-in short coding-assistant prompt; it is
not the full Pi coding-agent CLI.

Each session holds **one task**. Repeating `run` with the same input and configuration
returns the original submission; a different input/configuration requires a new
session directory. `resume` uses persisted configuration and never resubmits the prompt.
The final answer goes to stdout; session information, errors, and final usage go to stderr.
`inspect` prints the manifest, submission pointer, pending work, usage, and (for
`editable`/`freehand`) committed working-context state as JSON. The editable file is
`SESSION/transcript.json`; `transcript --session DIR` still prints immutable entries.
See the [format, failure behavior, and `context-restore` command](docs/editable-context.md)
before using either context-editing profile. `freehand` also prints committed meter
notifications to stderr and exposes meter/recovery state through `inspect`.

Ctrl-C/SIGTERM closes the harness, preserving unfinished work for resume. After a
hard crash, the writer lock can take 30 seconds to expire. Only one process may open
a session at a time, including `inspect`. Use local storage, not a network filesystem.

**Commands run with your permissions, without a sandbox or approval prompt.** Use
an externally provisioned container/VM for untrusted tasks. Durable state does not
make shell side effects exactly-once; an interrupted Bash call is not automatically
rerun. Session databases contain conversation history and may contain sensitive data.

## Experiment 001: request overhead

Compare the **latest published upstream Pi and FreeHand releases** with our installed
baseline and a clearly labeled, nonfunctional FreeHand request fixture. This is an
independent measurement of first-request instructions and tool schemas—not a paper
reproduction or a task-performance benchmark.

```bash
npm run experiment:overhead           # capture current releases; no paid model calls
npm run experiment:overhead:recount   # recount saved fixtures offline
```

See [the experiment protocol](experiments/request-overhead/README.md) for isolation,
version selection, counting rules, replay commands, and limitations.

[Initial results (2026-12-09)](docs/experiment-001.md): upstream Pi **1,135** tokens;
upstream FreeHand bare runtime **604**; our baseline **634**; request-only fixture
**307**. See the report for configuration differences and counting limitations.

## Experiment 002: paid coding-task pilot

Run three deterministically graded JavaScript repairs with matched inputs under
`baseline` and `freehand` (six trials). A credential-free preview is the default:

```bash
npm run benchmark -- --list
npm run benchmark
# From a terminal where OPENAI_API_KEY is already set:
npm run benchmark -- --live --provider openai --model gpt-6.2-astra --max-cost-usd 2
```

This executes real tools and **paid requests**. Defaults: 8 model dispatches,
2,048 output tokens per dispatch, 8 tool rounds and 180 seconds per trial.
The $2 flag is a **reported-cost stop threshold, not a hard bill cap**.
Use `--profiles baseline,shell,editable,freehand` for all four ablations.
Artifacts and JSON/Markdown reports go to a fresh, ignored directory under
`experiments/results/`. No API key is stored in the manifest.

See [the pilot protocol](docs/experiment-002.md) for scoring, paired ordering,
accounting, execution boundaries and limitations. This is a small custom functional
pilot, not a public leaderboard benchmark or a test of long-context effectiveness.
The first paid six-trial run passed all tasks under both profiles at an estimated
$0.3805 total; neither profile needed context management. See the protocol for details.

## Experiment 003: official scientific task

Experiment 003 uses the official Terminal-Bench Science
`ambient-rna-correction` task with **baseline, our FreeHand port, and upstream
FreeHand**, defaulting to GPT-6-astra with high reasoning. It uses pinned inputs,
fresh task containers and the official separate verifier—not the custom pilot grader.

```bash
npm run benchmark:science -- prepare
npm run benchmark:science -- doctor     # start OrbStack/Docker first
npm run benchmark:science -- validate   # oracle, no-op, and installation checks; no inference
npm run benchmark:science -- run        # preview
npm run benchmark:science -- run --live # authenticated terminal; three paid trials
```

**Container validation passed**: oracle reward 1, no-op reward 0, and all three
harness setup checks succeeded. After repairing an upstream launch bug and
revalidating, **upstream passed 16/16 checks**, while baseline passed 15/16 and
our FreeHand port passed 14/16 (both official failures). The three completed model
attempts cost an estimated **$10.32** in total. This is one attempt per arm, not
evidence of a systematic advantage. The next step is trajectory analysis. The official task
allows 8 hours with 4 CPUs/12 GiB RAM; this experiment has **no dollar stop**.
See [Experiment 003](docs/experiment-003.md) for prerequisites, evidence, and why
this is a current-task replication rather than an exact reproduction of paper scores.

## Real model tool-calling smoke test

Configure a provider API key in your terminal environment, then:

```bash
npm run build
node dist/cli.js models --provider openai
npm run smoke:live -- --live --provider openai --model gpt-6-sol
```

This opt-in command makes **paid model requests and executes real Bash**, with a
three-tool-round/180-second smoke limit (not a hard dollar cap). It checks a random
file's digest against the output file, final answer, and paired durable tool-call
records. A subsequent user-run shell smoke with `openai/gpt-6.2-astra` passed all four
checks. Automated tests use faux responses and a local HTTP/SSE simulator; that
smoke result does not establish benchmark performance or verify every profile.

See [live tool calling](docs/live-tool-calling.md) for setup, evidence, limits, and
normal tasks using `--profile shell`. The experiment's request-only fixture is not
used by this executable profile.
