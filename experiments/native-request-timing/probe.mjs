/** Pi Durable 1.7.0 timing fixture. Run after npm run build. No production profile is installed. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  createRegistry,
  defineExtension,
  defineTask,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  MemoryStorage,
  ProviderDoc,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createRequestGuard } from "../../dist/freehand/request-guard.js";

const u = (content) => ({ role: "user", timestamp: 1, content });
const draft = (target, text) => ({
  action: "replace",
  target,
  messages: [u(text)],
});
function reply(res, first) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let seq = 0;
  const emit = (type, data) =>
    res.write(
      `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`,
    );
  const id = first ? "resp_tool" : "resp_done";
  const item = first
    ? {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "noop",
        arguments: "{}",
        status: "completed",
      }
    : {
        type: "message",
        id: "msg_done",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done", annotations: [] }],
      };
  emit("response.created", {
    response: { id, status: "in_progress", output: [] },
  });
  emit("response.output_item.added", {
    output_index: 0,
    item: first ? { ...item, arguments: "" } : { ...item, content: [] },
  });
  if (first)
    emit("response.function_call_arguments.done", {
      output_index: 0,
      item_id: item.id,
      arguments: "{}",
    });
  else
    emit("response.output_text.delta", {
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: "Done",
    });
  emit("response.output_item.done", { output_index: 0, item });
  emit("response.completed", {
    response: {
      id,
      status: "completed",
      output: [item],
      model: "gpt-6-sol",
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    },
  });
  res.end();
}
async function run(mode) {
  const wire = [],
    adapter = [],
    cutoffs = [],
    denied = [],
    boundaries = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    wire.push(JSON.parse(Buffer.concat(chunks)));
    reply(res, wire.length === 1);
  });
  await new Promise((ok, no) =>
    server.once("error", no).listen(0, "127.0.0.1", ok),
  );
  let h, root, seed;
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const provider = openaiProvider(),
      model = {
        ...provider.getModels().find((m) => m.id === "gpt-6-sol"),
        baseUrl,
      };
    const models = createModels({
      authContext: {
        env: async (n) =>
          n === "OPENAI_API_KEY" ? "sk-local-fake" : undefined,
        fileExists: async () => false,
      },
    });
    models.setProvider({
      ...provider,
      baseUrl,
      getModels: () => [model],
      getAllModels: () => [model],
    });
    // Tap the real adapter AFTER the production guard, before conversion to Responses HTTP.
    const tap = new Proxy(models, {
      get(t, k) {
        if (k === "streamSimple")
          return (m, r, o) => {
            assert.equal(m.baseUrl, baseUrl);
            adapter.push(structuredClone(r.messages));
            return t.streamSimple(m, r, o);
          };
        const v = Reflect.get(t, k);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const guard = createRequestGuard(tap);
    const Boundary = defineTask({
      name: "probe.receipt",
      version: 1,
      initial: () => ({ phase: "apply" }),
      phases: {
        apply: async (task, rt, c) => {
          await rt.commit(async (tx) => {
            const accepted = mode !== "failed";
            await tx.appendEntry(rt.conversationId, {
              kind: "probe.receipt",
              data: { ...task.input, accepted },
              ...(accepted ? { edits: [draft(seed.id, "COMMITTED")] } : {}),
            });
            return {
              status: "terminal",
              outcome: accepted
                ? { status: "completed", result: null }
                : {
                    status: "failed",
                    error: { message: "injected sync failure" },
                  },
            };
          }, c);
        },
      },
      abort: (_t, rt, c) =>
        rt.commit(
          () => ({ status: "terminal", outcome: { status: "aborted" } }),
          c,
        ),
    });
    const noop = defineTool({
      name: "noop",
      description: "Synthetic tool",
      parameters: obj({}),
      execute: async () => ({}),
    });
    const ext = defineExtension({
      name: "probe.timing",
      tools: [noop],
      tasks: [Boundary],
      hooks: [
        hook(GenerationTask, {
          afterTools: (assistant, results) => {
            boundaries.push({ assistant, results });
            return mode === "missing"
              ? undefined
              : { tasks: [hookTask(Boundary, { assistant, results })] };
          },
          beforeRequest: async ({ messages }, api, c) => {
            const task = await h.getTask(api.taskId, c),
              cp = task.state.checkpoint;
            assert.equal(cp.phase, "request");
            const view = await root.context(c, { at: cp.cutoff });
            assert.deepEqual(messages, view.messages);
            cutoffs.push(cp.cutoff);
            // Single fresh conversation and single round: derive the obligation from immutable raw
            // assistant/result entries, not a hook-local 'did afterTools run?' or the effective view.
            const rows = (
              await root.entries({ order: "ascending" }, 100, undefined, c)
            ).items;
            const end = rows.findIndex((e) => e.id === cp.cutoff);
            assert.notEqual(end, -1);
            const prefix = rows.slice(0, end + 1),
              result = prefix.find((e) => e.kind === "pi.tool-result");
            if (result) {
              const assistant = prefix.find((e) =>
                e.model?.some(
                  (m) =>
                    m.role === "assistant" &&
                    m.content?.some((p) => p.type === "toolCall"),
                ),
              );
              assert.ok(assistant);
              const receipt = prefix.find(
                (e) =>
                  e.kind === "probe.receipt" &&
                  e.data.assistant === assistant.id &&
                  e.data.results.length === 1 &&
                  e.data.results[0] === result.id,
              );
              if (receipt?.data.accepted !== true) {
                denied.push(receipt ? "failed" : "missing");
                throw Error("No successful boundary receipt");
              }
              // Deliberately append AFTER prepare. The current head changes, but its content
              // may not replace the already-prepared view on this dispatch.
              await root.commit(
                (tx) =>
                  tx.appendEntry(root.id, {
                    kind: "probe.late",
                    edits: [draft(seed.id, "LATE")],
                  }),
                c,
              );
            }
            const identity = await api.snapshot(
              ProviderDoc,
              api.conversationId,
              c,
            );
            return {
              messages: guard.approve(messages, {
                ...cp.model,
                sessionId: identity.sessionId,
              }),
            };
          },
        }),
      ],
    });
    const registry = createRegistry();
    registry.install(ext);
    h = await Harness.open(
      new MemoryStorage(),
      {
        models: guard.models,
        registry,
        settings: { retry: { enabled: false }, compaction: { enabled: false } },
      },
      ctx,
    );
    root = await h.root(ctx, {
      agent: {
        model: { provider: "openai", modelId: model.id },
        extensions: [ext],
        compaction: { enabled: false },
      },
    });
    seed = await root.commit(
      (tx) =>
        tx.appendEntry(root.id, { kind: "probe.seed", model: [u("ORIGINAL")] }),
      ctx,
    );
    const result = await (
      await root.submit({ type: "input", content: "Run noop" }, ctx)
    ).wait(ctx);
    await root.waitForIdle(ctx);
    assert.equal(cutoffs.length, 2);
    assert.equal(boundaries.length, 1);
    assert.equal(
      result.status,
      mode === "accepted" ? "done" : "unanswered",
      JSON.stringify(result),
    );
    assert.deepEqual(denied, mode === "accepted" ? [] : [mode]);
    if (mode !== "accepted")
      assert.match(result.detail, /no one-use context approval/);
    assert.equal(adapter.length, mode === "accepted" ? 2 : 1);
    assert.equal(wire.length, adapter.length);
    for (const [i, msgs] of adapter.entries())
      assert.deepEqual(
        msgs,
        (await root.context(ctx, { at: cutoffs[i] })).messages,
      );
    assert.match(JSON.stringify(wire[0].input), /ORIGINAL/);
    if (mode === "accepted") {
      assert.match(JSON.stringify((await root.context(ctx)).messages), /LATE/);
      assert.match(JSON.stringify(wire[1].input), /COMMITTED/);
      assert.doesNotMatch(JSON.stringify(wire[1]), /LATE|ORIGINAL/);
      assert.deepEqual(wire[1].input, [
        {
          type: "additional_tools",
          role: "developer",
          tools: [
            {
              type: "function",
              name: "noop",
              description: "Synthetic tool",
              parameters: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
              strict: false,
            },
          ],
        },
        ...["COMMITTED", "Run noop"].map((text) => ({
          role: "user",
          content: [{ type: "input_text", text }],
        })),
        {
          type: "function_call",
          id: "fc_1",
          call_id: "call_1",
          name: "noop",
          status: "completed",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: "(no tool output)",
        },
      ]);
      assert.equal(wire[1].previous_response_id, undefined);
    }
    if (process.argv.includes("--capture"))
      console.log(JSON.stringify({ mode, adapter, wire }));
    console.log(
      JSON.stringify({
        mode,
        cutoffs,
        denied,
        status: result.status,
        adapterCalls: adapter.length,
        httpCalls: wire.length,
        postToolHttp: wire.length - 1,
      }),
    );
  } finally {
    try {
      await h?.close(ctx);
    } finally {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
  }
}
for (const mode of ["accepted", "missing", "failed"]) await run(mode);
