# Experiment 001 — first-request instructions and tool schemas

**Independent experiment. No comparison with paper results.**

Date: 2026-12-09. The upstream entries use the latest **published releases** available at execution, not paper-matched versions or unreleased main-branch code.

## Results

Local token counts using `js-tiktoken` 1.0.21, `o200k_base`:

| Configuration | Version | Instructions | Tool schemas | Total | Tools |
|---|---|---:|---:|---:|---:|
| Upstream Pi — clean headless core | 1.8.0 | 459 | 676 | **1,135** | 4 |
| Upstream FreeHand — bare headless runtime | 0.1.4 | 248 | 356 | **604** | 1 |
| Our durable baseline | project 0.1.0 / Pi Durable 1.7.0 | 17 | 617 | **634** | 4 |
| Our FreeHand request fixture — **not functional** | project 0.1.0 / Pi Durable 1.7.0 | 197 | 110 | **307** | 1 |

Under this convention and these configurations, upstream FreeHand has **531 fewer tokens (46.8%)** of instruction/schema material than upstream Pi. That is a first-request surface measurement—not a task-cost, accuracy, speed, or quality result.

Our baseline has an intentionally tiny custom prompt, explaining its very low instruction count. It is not the full Pi coding-agent configuration. The fixture is a design specimen, not a completed FreeHand port, and must not be ranked as a functioning agent.

A useful current-version detail: upstream FreeHand requires a `description` argument on Bash calls with substantial instructions for writing that description. The audit counts this verbatim. Our fixture omits that argument; part of its smaller schema is this deliberate design difference, not a benefit conferred by durability.

## Scope and limitations

- Common user task: `Reply with OK.`; common provider format/model identity: OpenAI Responses / `gpt-6-astra`, high reasoning. No inference was performed.
- Pi is captured from its real CLI, with core tools and no extensions, MCP, skills, project/user context files, or prompt templates.
- FreeHand is captured from its shipped bare headless runtime. Its CLI frontend normally prepends an environment context block to the user message. We deliberately omit that wrapper to keep the task input identical. **This is not a comparison of complete default CLI requests.**
- Counts include all system/developer instruction text and function-tool declarations, including Pi's positional `additional_tools` input blocks. In-band reasoning `configuration_update` records are preserved but excluded as configuration metadata.
- Temporary paths are normalized. Tool definitions use compact JSON with sorted object keys; all array order, descriptions, constraints and strictness fields are retained.
- Total is the sum of separately tokenized instruction text and tool-definition JSON. User input, role framing, metadata, and transport envelopes are excluded. These are not provider billing counts.
- There are no paid model calls or executed agent tools. Upstream capture processes have clean credential-free environments and network guards; these are not an OS sandbox.

## Reproducibility

A second capture using the recorded release artifacts produced **identical normalized request bodies and identical counts for all four configurations**. A subsequent fresh-latest run returned the same releases and counts. This verifies deterministic capture/recount behavior, not statistical significance.

- [Protocol, commands and implementation](../experiments/request-overhead/README.md)
- [Saved sanitized requests and release metadata](../experiments/request-overhead/fixtures/2026-12-09/)
- [Full generated report](../experiments/results/request-overhead-2026-12-09-final/report.md) — local, git-ignored
- [Machine-readable result](../experiments/results/request-overhead-2026-12-09-final/results.json) — local, git-ignored

The generated run also records archive checksums, installed dependency versions, platform/runtime versions, and local implementation hashes. Sources are downloaded into temporary storage and removed afterward; no upstream package is installed into this project and no package-age policy is changed.

```bash
# New experiment: resolve latest published releases again
npm run experiment:overhead

# Offline: recount the checked-in sanitized captures
npm run experiment:overhead:recount

# Re-capture the same archived release versions
npm run experiment:overhead -- \
  --sources experiments/request-overhead/fixtures/2026-12-09/sources.json \
  --out experiments/results/my-replay
```

## Conclusion

The current upstream configurations have different model-facing surfaces, and much of that surface lives in tool schemas rather than the top-level prompt. Our durable baseline does not inject transaction/recovery guidance into its prompt, but its built-in tools still carry schema overhead. Nothing in this experiment establishes the effectiveness of the unfinished FreeHand profile; that requires implementing it and running task-level experiments.
