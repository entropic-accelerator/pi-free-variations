# Documentation

[Pi Durable README](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md)
[Pi Durable Examples](https://github.com/earendil-works/pi/tree/main/packages/durable/test/examples)
[Pi Durable Architecture Intro](https://earendil.com/posts/pi-durable/)
[FreeHand Source Code](https://github.com/microsoft/FreeHand)
[FreeHand Paper](https://arxiv.org/abs/2612.02442)

Freehand-inspired capability Pi Durable customization
--------------------------------------------------------

Minimalist system prompt section()
Bash-only toolset Per-conversation tool selection
Custom Bash implementation defineTool() or tool override
Disable automatic compaction Harness settings
Custom compaction strategy CompactionTask.beforeCompact
Model-managed context GenerationTask.beforeRequest
Context and cost telemetry Usage documents and generation hooks
Persistent memory Custom conversation documents
Custom continuation logic GenerationTask.onYield
Custom execution environment ExecutionEnv
Recursive subagents Conversations and durable tasks
Tool execution interception ToolTask.beforeTool and afterTool
