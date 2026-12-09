# Experiment 001 — current first-request overhead

**An independent experiment, not a reproduction of or comparison with paper results.**

Question: how much instruction text and tool-schema material does each configuration add before task work begins?

## Run

Requires this project's Node version, Python 3.10+, and internet access to npm/PyPI for release metadata and archives. No API keys, pip installation, containers, model calls, or tool execution are required.

```bash
npm ci
npm run experiment:overhead
# Optional output location (must not already exist):
npm run experiment:overhead -- --out experiments/results/my-audit
```

Each run resolves **latest published releases**: npm's `@earendil-works/pi-coding-agent/latest` and PyPI's `freehand-ai`. These are releases, not unreleased `main` branch commits. Versions and archive integrity hashes are recorded at run time. Do not use the first run's versions as permanent “latest” defaults.

The project baseline is measured at its installed version, not upgraded to match upstream. The report distinguishes it from both upstreams.

### Replay and recount

Replay exact release artifacts from a prior run (still requires downloading the archives):

```bash
npm run experiment:overhead -- \
  --sources experiments/request-overhead/fixtures/2026-12-09/sources.json \
  --out experiments/results/replayed-audit
```

Recount saved requests **offline**, without running upstream code:

```bash
npm run experiment:overhead:recount
# Or point to another run's captures/ directory:
npm run experiment:overhead:recount -- experiments/results/my-audit/captures
```

The checked-in `fixtures/2026-12-09/` captures support offline regression tests. Their versions are frozen test inputs, not version selection for future fresh experiments. Upstream attribution is in `fixtures/THIRD_PARTY_NOTICES.md`.

## Configurations

1. **Upstream Pi, clean headless core:** launch its real bundled CLI with no personal/project resources, extensions, MCP, skills, or prompt templates. Retain the default four core tools and shipped prompt. Override only the OpenAI endpoint and dummy credential for capture. A loopback HTTP server receives the first Responses payload; the CLI is then stopped without a model response.
2. **Upstream FreeHand, bare headless runtime:** run the shipped stdlib agent with its real prompt and tool schema. Stop at `Agent.sending`, immediately before network dispatch. Use headless defaults, including disabled progress updates. No prompt/schema hand transcription. The CLI frontend normally adds an environment block to the user message; this runtime capture deliberately omits that wrapper to keep the task input identical. It is **not** a full-default-CLI overhead measurement.
3. **Our durable baseline:** select the actual baseline extensions inside Pi Durable and capture the assembled request with a faux provider. Serialize those messages through the installed OpenAI adapter, stopping at `onPayload` before HTTP. This measures real host prompt/tool assembly, not storage cost.
4. **Our FreeHand fixture:** a deliberately **nonfunctional request-only design specimen**, passed through the same durable capture path. Its tool throws if executed. It does not implement editable context, images, or the meter. It omits upstream's required `description` argument and uses a different prompt; its smaller count is not a port performance result.

All use the same `Reply with OK.` user message, OpenAI Responses format, `gpt-6-astra` model identity, and high reasoning setting. No inference is performed, so model availability and output quality are not tested. Pi's in-band `configuration_update` reasoning setting is preserved in the capture but excluded from instructions/schema counts.

## Counting protocol

- **Tokenizer:** pinned `js-tiktoken` 1.0.21 with `o200k_base`. This is a common local yardstick, not a claim about the provider's exact tokenizer or billing.
- **Instructions:** top-level `instructions` plus text from all system/developer input messages, in order, joined with two newlines.
- **Tool schemas:** function declarations from both top-level `tools` and Pi's positional `additional_tools` input blocks. Retain descriptions, constraints, strictness and all schema fields. Serialize as compact JSON with recursively sorted object keys; preserve array order.
- **Total:** tokenize instruction text and schema JSON separately, then add. This intentionally excludes message framing, user input, request metadata, transport envelopes, output tokens, and runtime state not sent to the model.
- **Normalization:** replace only environment-specific paths with `/workspace`, `/session`, `/opt/pi`, `/home/audit`, or `/audit-run`; redact session cache identity. This prevents temporary directory names from deciding the ranking. No instruction or schema content is removed.
- **Fail closed:** unexpected input item types, images, extra/different user messages, missing/duplicate tool declarations, and unknown configuration-update fields fail the experiment rather than silently undercount. Captures remain available to inspect on a parsing failure.

The number is **instructions-plus-schemas under this convention**, not an exact count of all provider input tokens. Canonical JSON key ordering and joining rules are part of the protocol, not inferred provider serialization rules.

## Isolation and dependencies

Archives are checksum-verified and unpacked into a temporary directory without following links. Pi's published self-contained bundle and FreeHand's stdlib runtime are executed directly; their packages are **not installed into this project**, and no package-age policy is changed. This deliberately executes approved current upstream code even when a local package manager would defer installing a recent release.

Child environments contain no inherited API credentials and use a clean HOME, workspace and config directory. Pi runs offline with a Node connection guard allowing only the local capture port. FreeHand's socket methods reject network connections; its sending callback stops execution. The durable serializer also has a deny-network guard. No tools execute.

These controls prevent accidental configuration/credential loading and model traffic in this experiment. They are not an OS security sandbox against malicious upstream code. Inspect source or use a disposable container if that boundary is required. Upstream archives are deleted after each run.

## Artifacts and conclusions

Each output directory contains `report.md`, `results.json`, release metadata, implementation hashes, sanitized provider captures, and the exact counted instruction/schema files. Generated runs are git-ignored; the initial sanitized regression captures are checked in separately.

The experiment can establish differences in the first-request model-facing surface. It cannot establish task accuracy, total session cost, latency, context-management quality, or the operational cost of durability. A single deterministic capture is sufficient for this measurement; repeated captures verify reproducibility, not statistical significance.
