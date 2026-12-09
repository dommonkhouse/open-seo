import type { LanguageModelV3 } from "@openrouter/ai-sdk-provider";
import { APICallError, streamText } from "ai";
import { describe, expect, it, vi } from "vitest";
import { openRouterCostUsd } from "@/server/lib/chatAgent";
import {
  classifyProviderError,
  createFailoverModel,
  type FailoverLogRecord,
} from "@/server/lib/llm-failover";

type StreamResult = Awaited<ReturnType<LanguageModelV3["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;
type CallOptions = Parameters<LanguageModelV3["doStream"]>[0];

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const FINISH = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: USAGE,
} as const satisfies StreamPart;

const CALL: CallOptions = {
  prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

function apiError(statusCode?: number): APICallError {
  return new APICallError({
    message: `status ${statusCode ?? "none"}`,
    url: "https://example.test",
    requestBodyValues: {},
    statusCode,
  });
}

function textParts(text: string): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: text },
    { type: "text-end", id: "t" },
    FINISH,
  ];
}

type Step = StreamPart | { throw: unknown };

// A fake provider whose doStream either throws up front or yields `steps`
// (a step can be a mid-stream thrown error).
function fakeModel(
  modelId: string,
  behaviour: { throws?: unknown; steps?: Step[]; hang?: boolean },
) {
  const doStream = vi.fn(async (options: CallOptions) => {
    if (behaviour.throws !== undefined) throw behaviour.throws;
    const steps = behaviour.steps ?? [];
    let index = 0;
    const stream = new ReadableStream<StreamPart>({
      pull(controller) {
        if (behaviour.hang) return new Promise<void>(() => {});
        if (index >= steps.length) {
          controller.close();
          return;
        }
        const step = steps[index++];
        if ("throw" in step) controller.error(step.throw);
        else controller.enqueue(step);
      },
    });
    void options;
    return { stream };
  });
  const doGenerate = vi.fn(async () => {
    if (behaviour.throws !== undefined) throw behaviour.throws;
    return {
      content: [{ type: "text" as const, text: modelId }],
      finishReason: { unified: "stop" as const, raw: "stop" },
      usage: USAGE,
      warnings: [],
    };
  });
  const model: LanguageModelV3 = {
    specificationVersion: "v3",
    provider: `fake.${modelId}`,
    modelId,
    supportedUrls: {},
    doGenerate,
    doStream,
  };
  return { model, doStream, doGenerate };
}

async function drain(stream: ReadableStream<StreamPart>) {
  const parts: StreamPart[] = [];
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { parts, error: undefined };
      parts.push(value);
    }
  } catch (error) {
    return { parts, error };
  }
}

function setup(
  models: ReturnType<typeof fakeModel>[],
  firstChunkTimeoutMs?: number,
) {
  const logs: FailoverLogRecord[] = [];
  const failover = createFailoverModel(
    models.map((m, i) => ({
      provider: `p${i + 1}`,
      modelId: m.model.modelId,
      load: async () => m.model,
    })),
    { log: (record) => logs.push(record), firstChunkTimeoutMs },
  );
  return { failover, logs };
}

const deltas = (parts: StreamPart[]) =>
  parts.flatMap((p) => (p.type === "text-delta" ? [p.delta] : []));

describe("classifyProviderError", () => {
  it.each([401, 402, 403, 408, 429, 500, 502, 503, 504, 529])(
    "treats HTTP %i as retriable",
    (status) => {
      expect(classifyProviderError(apiError(status))).toEqual({
        status,
        retriable: true,
      });
    },
  );

  it.each([400, 404, 422])("fails closed on HTTP %i", (status) => {
    expect(classifyProviderError(apiError(status)).retriable).toBe(false);
  });

  it("treats a request with no HTTP response as a network failure", () => {
    expect(classifyProviderError(apiError(undefined))).toEqual({
      status: "network",
      retriable: true,
    });
  });

  it("maps in-stream provider error objects to HTTP equivalents", () => {
    expect(
      classifyProviderError({ type: "overloaded_error", message: "busy" }),
    ).toEqual({ status: 529, retriable: true });
    expect(
      classifyProviderError({ type: "invalid_request_error", message: "bad" }),
    ).toEqual({ status: 400, retriable: false });
  });

  it("fails closed on unknown errors", () => {
    expect(classifyProviderError(new Error("bug"))).toEqual({
      status: "error",
      retriable: false,
    });
  });
});

describe("createFailoverModel doStream", () => {
  it("uses the primary provider when it succeeds and logs one record", async () => {
    const a = fakeModel("a", { steps: textParts("from a") });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover, logs } = setup([a, b]);

    const { stream } = await failover.doStream(CALL);
    const { parts, error } = await drain(stream);

    expect(error).toBeUndefined();
    expect(deltas(parts)).toEqual(["from a"]);
    expect(b.doStream).not.toHaveBeenCalled();
    expect(logs).toEqual([
      {
        component: "openseo-llm",
        provider: "p1",
        model: "a",
        attempt: 1,
        status: "ok",
        fallback_used: false,
      },
    ]);
  });

  it.each([401, 402, 403, 408, 429, 500, 502, 503, 504, 529])(
    "fails over before the first chunk on HTTP %i",
    async (status) => {
      const a = fakeModel("a", { throws: apiError(status) });
      const b = fakeModel("b", { steps: textParts("from b") });
      const { failover, logs } = setup([a, b]);

      const { parts } = await drain((await failover.doStream(CALL)).stream);

      expect(deltas(parts)).toEqual(["from b"]);
      expect(logs.map((l) => [l.provider, l.status, l.fallback_used])).toEqual([
        ["p1", status, false],
        ["p2", "ok", true],
      ]);
    },
  );

  it.each([400, 422])("fails closed on HTTP %i (no failover)", async (s) => {
    const error = apiError(s);
    const a = fakeModel("a", { throws: error });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover } = setup([a, b]);

    await expect(failover.doStream(CALL)).rejects.toBe(error);
    expect(b.doStream).not.toHaveBeenCalled();
  });

  it("fails over on a network error", async () => {
    const a = fakeModel("a", { throws: apiError(undefined) });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover, logs } = setup([a, b]);

    const { parts } = await drain((await failover.doStream(CALL)).stream);
    expect(deltas(parts)).toEqual(["from b"]);
    expect(logs[0].status).toBe("network");
  });

  it("fails over when the first chunk does not arrive in time", async () => {
    const a = fakeModel("a", { hang: true });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover, logs } = setup([a, b], 20);

    const { parts } = await drain((await failover.doStream(CALL)).stream);
    expect(deltas(parts)).toEqual(["from b"]);
    expect(logs[0].status).toBe("timeout");
  });

  it("fails over on an in-stream error before any content, without leaking the failed provider's preamble", async () => {
    const a = fakeModel("a", {
      steps: [
        { type: "stream-start", warnings: [{ type: "other", message: "a" }] },
        { type: "error", error: { type: "overloaded_error", message: "x" } },
      ],
    });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover, logs } = setup([a, b]);

    const { parts } = await drain((await failover.doStream(CALL)).stream);
    const starts = parts.filter((p) => p.type === "stream-start");
    expect(starts).toEqual([{ type: "stream-start", warnings: [] }]);
    expect(parts.some((p) => p.type === "error")).toBe(false);
    expect(deltas(parts)).toEqual(["from b"]);
    expect(logs[0].status).toBe(529);
  });

  it("propagates a mid-stream error after content without replaying on the next provider", async () => {
    const boom = apiError(503);
    const a = fakeModel("a", {
      steps: [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "partial" },
        { throw: boom },
      ],
    });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover, logs } = setup([a, b]);

    const { parts, error } = await drain(
      (await failover.doStream(CALL)).stream,
    );

    expect(deltas(parts)).toEqual(["partial"]);
    expect(error).toBe(boom);
    expect(b.doStream).not.toHaveBeenCalled();
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("ok");
  });

  it("passes a mid-stream error chunk through after content", async () => {
    const a = fakeModel("a", {
      steps: [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "partial" },
        { type: "error", error: { type: "overloaded_error" } },
      ],
    });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover } = setup([a, b]);

    const { parts } = await drain((await failover.doStream(CALL)).stream);
    expect(parts.map((p) => p.type)).toEqual([
      "text-start",
      "text-delta",
      "error",
    ]);
    expect(b.doStream).not.toHaveBeenCalled();
  });

  it("treats a tool call as committed output: a later error is not replayed", async () => {
    const boom = apiError(500);
    const a = fakeModel("a", {
      steps: [
        { type: "stream-start", warnings: [] },
        { type: "tool-input-start", id: "c1", toolName: "lookup" },
        { type: "tool-input-end", id: "c1" },
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "lookup",
          input: '{"q":"x"}',
        },
        { throw: boom },
      ],
    });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover } = setup([a, b]);

    const { parts, error } = await drain(
      (await failover.doStream(CALL)).stream,
    );
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
    expect(error).toBe(boom);
    expect(b.doStream).not.toHaveBeenCalled();
  });

  it("delivers the fallback provider's tool call exactly once after a pre-first-chunk failover", async () => {
    const a = fakeModel("a", { throws: apiError(429) });
    const b = fakeModel("b", {
      steps: [
        { type: "stream-start", warnings: [] },
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "lookup",
          input: "{}",
        },
        { ...FINISH, finishReason: { unified: "tool-calls", raw: "tool" } },
      ],
    });
    const { failover } = setup([a, b]);

    const { parts } = await drain((await failover.doStream(CALL)).stream);
    expect(parts.filter((p) => p.type === "tool-call")).toHaveLength(1);
  });

  it("does not fail over when the caller aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const a = fakeModel("a", { throws: apiError(503) });
    const b = fakeModel("b", { steps: textParts("from b") });
    const { failover } = setup([a, b]);

    await expect(
      failover.doStream({ ...CALL, abortSignal: controller.signal }),
    ).rejects.toBeDefined();
    expect(b.doStream).not.toHaveBeenCalled();
  });

  it("throws the last provider's error when every provider fails", async () => {
    const last = apiError(503);
    const a = fakeModel("a", { throws: apiError(429) });
    const b = fakeModel("b", { throws: last });
    const { failover, logs } = setup([a, b]);

    await expect(failover.doStream(CALL)).rejects.toBe(last);
    expect(logs.map((l) => l.status)).toEqual([429, 503]);
  });

  it("passes finish-chunk provider metadata through unchanged (OpenRouter cost survives)", async () => {
    const a = fakeModel("a", {
      steps: [
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "x" },
        {
          ...FINISH,
          providerMetadata: { openrouter: { usage: { cost: 0.0123 } } },
        },
      ],
    });
    const { failover } = setup([a]);

    const { parts } = await drain((await failover.doStream(CALL)).stream);
    const finish = parts.find((p) => p.type === "finish");
    expect(
      openRouterCostUsd(finish?.type === "finish" && finish.providerMetadata),
    ).toBe(0.0123);
  });

  it("works end to end under the AI SDK's streamText", async () => {
    const a = fakeModel("a", { throws: apiError(529) });
    const b = fakeModel("b", { steps: textParts("hello from b") });
    const { failover } = setup([a, b]);

    const result = streamText({ model: failover, prompt: "hi", maxRetries: 0 });
    expect(await result.text).toBe("hello from b");
  });
});

describe("createFailoverModel doGenerate", () => {
  it("fails over on a retriable error and fails closed on 400", async () => {
    const a = fakeModel("a", { throws: apiError(429) });
    const b = fakeModel("b", {});
    const { failover, logs } = setup([a, b]);
    const result = await failover.doGenerate(CALL);
    expect(result.content).toEqual([{ type: "text", text: "b" }]);
    expect(logs.map((l) => l.status)).toEqual([429, "ok"]);

    const c = fakeModel("c", { throws: apiError(400) });
    const d = fakeModel("d", {});
    const closed = setup([c, d]).failover;
    await expect(closed.doGenerate(CALL)).rejects.toBeInstanceOf(APICallError);
    expect(d.doGenerate).not.toHaveBeenCalled();
  });
});
