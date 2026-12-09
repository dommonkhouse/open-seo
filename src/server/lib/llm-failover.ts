import type { LanguageModelV3 } from "@openrouter/ai-sdk-provider";
import { APICallError } from "ai";

// Ordered cross-provider failover for the self-hosted chat agents. Wraps
// several LanguageModelV3 instances behind one: each call tries the first
// provider, and on an outage-type error (auth/billing/rate-limit/5xx/timeout/
// network) moves on to the next. Request errors (400/422 and anything not
// listed below) fail closed so caller bugs are never masked by a retry on a
// different provider.
//
// Streaming: a provider may only be swapped out BEFORE it has emitted any
// content (text, reasoning, tool input/call, finish). Once a chunk has reached
// the consumer, later errors propagate as-is — never replayed on another
// provider, which would duplicate partial output or tool calls.

type StreamResult = Awaited<ReturnType<LanguageModelV3["doStream"]>>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer T> ? T : never;
type CallOptions = Parameters<LanguageModelV3["doStream"]>[0];

export type FailoverCandidate = {
  // Stable label for telemetry, e.g. "anthropic-ultra". Never a secret.
  provider: string;
  modelId: string;
  // Builds the provider model on first use. Lazy so provider SDKs stay out of
  // the worker's eager startup graph (see vite-plugin-lean-worker-bundle.ts)
  // and fallback providers are only loaded when actually needed.
  load: () => Promise<LanguageModelV3>;
};

type AttemptStatus = "ok" | number | "network" | "timeout" | "error";

export type FailoverLogRecord = {
  component: "openseo-llm";
  provider: string;
  model: string;
  attempt: number;
  status: AttemptStatus;
  fallback_used: boolean;
};

type FailoverOptions = {
  // Max wait for a provider's first stream chunk before failing over.
  firstChunkTimeoutMs?: number;
  log?: (record: FailoverLogRecord) => void;
};

const RETRIABLE_STATUS = new Set([
  401, 402, 403, 408, 429, 500, 502, 503, 504, 529,
]);

const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 60_000;

// Error-type names some providers send inside a 200 SSE stream (Anthropic's
// `event: error`, OpenAI's error objects) mapped to their HTTP equivalents.
const STREAM_ERROR_TYPE_STATUS: Record<string, number> = {
  overloaded_error: 529,
  rate_limit_error: 429,
  rate_limit_exceeded: 429,
  api_error: 500,
  server_error: 500,
  authentication_error: 401,
  permission_error: 403,
  billing_error: 402,
  insufficient_quota: 429,
  invalid_request_error: 400,
};

// Metadata chunks a provider emits before any content; buffered (not yet
// forwarded) so the attempt can still be abandoned for the next provider.
const PREAMBLE_PART_TYPES = new Set([
  "stream-start",
  "response-metadata",
  "raw",
]);

class FirstChunkTimeoutError extends Error {
  override name = "TimeoutError";
}

function defaultLog(record: FailoverLogRecord): void {
  console.log(JSON.stringify(record));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function statusFromErrorObject(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  for (const key of ["statusCode", "status"]) {
    const value = error[key];
    if (typeof value === "number") return value;
  }
  for (const key of ["type", "code"]) {
    const value = error[key];
    if (typeof value === "string" && value in STREAM_ERROR_TYPE_STATUS) {
      return STREAM_ERROR_TYPE_STATUS[value];
    }
  }
  if (isRecord(error.error)) return statusFromErrorObject(error.error);
  return undefined;
}

export function classifyProviderError(error: unknown): {
  status: AttemptStatus;
  retriable: boolean;
} {
  if (APICallError.isInstance(error)) {
    // No status code means the request never got an HTTP response
    // (DNS/connection failure) — the SDK wraps fetch errors this way.
    if (error.statusCode === undefined) {
      return { status: "network", retriable: true };
    }
    return {
      status: error.statusCode,
      retriable: RETRIABLE_STATUS.has(error.statusCode),
    };
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return { status: "timeout", retriable: true };
  }
  if (
    error instanceof TypeError &&
    /fetch|network|socket|connect/i.test(error.message)
  ) {
    return { status: "network", retriable: true };
  }
  const status = statusFromErrorObject(error);
  if (status !== undefined) {
    return { status, retriable: RETRIABLE_STATUS.has(status) };
  }
  return { status: "error", retriable: false };
}

// One attempt's abort signal: the caller's signal plus our first-chunk timer.
function attemptSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
) {
  const timer = new AbortController();
  const handle = setTimeout(
    () => timer.abort(new FirstChunkTimeoutError("first chunk timeout")),
    timeoutMs,
  );
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, timer.signal])
    : timer.signal;
  return {
    signal,
    timedOut: () => timer.signal.aborted,
    clear: () => clearTimeout(handle),
  };
}

// Rejects once `signal` aborts, so a provider stream that ignores its abort
// signal cannot hang the pre-content phase past the first-chunk timeout.
function abortedPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(signal.reason);
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

// Reads chunks until the first content chunk (commit) or an error before any
// content. Returns the buffered chunks plus the still-open reader.
async function readUntilFirstContent(
  reader: ReadableStreamDefaultReader<StreamPart>,
  signal: AbortSignal,
): Promise<
  | { kind: "committed"; buffered: StreamPart[]; done: boolean }
  | { kind: "error"; error: unknown; buffered: StreamPart[] }
> {
  const buffered: StreamPart[] = [];
  const aborted = abortedPromise(signal);
  // Avoid an unhandled rejection when the signal aborts after we return.
  aborted.catch(() => {});
  for (;;) {
    const { done, value } = await Promise.race([reader.read(), aborted]);
    if (done) return { kind: "committed", buffered, done: true };
    if (value.type === "error") {
      return {
        kind: "error",
        error: value.error,
        buffered: [...buffered, value],
      };
    }
    buffered.push(value);
    if (!PREAMBLE_PART_TYPES.has(value.type)) {
      return { kind: "committed", buffered, done: false };
    }
  }
}

function replayThenPipe(
  buffered: StreamPart[],
  reader: ReadableStreamDefaultReader<StreamPart>,
  sourceDone: boolean,
): ReadableStream<StreamPart> {
  return new ReadableStream<StreamPart>({
    start(controller) {
      for (const part of buffered) controller.enqueue(part);
      if (sourceDone) controller.close();
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        // Mid-stream failure after content was delivered: propagate, never
        // retry elsewhere.
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

export function createFailoverModel(
  candidates: FailoverCandidate[],
  options: FailoverOptions = {},
): LanguageModelV3 {
  if (candidates.length === 0) {
    throw new Error("createFailoverModel needs at least one provider");
  }
  const log = options.log ?? defaultLog;
  const firstChunkTimeoutMs =
    options.firstChunkTimeoutMs ?? DEFAULT_FIRST_CHUNK_TIMEOUT_MS;

  const record = (index: number, status: AttemptStatus): FailoverLogRecord => {
    const candidate = candidates[index];
    const entry: FailoverLogRecord = {
      component: "openseo-llm",
      provider: candidate.provider,
      model: candidate.modelId,
      attempt: index + 1,
      status,
      fallback_used: index > 0,
    };
    log(entry);
    return entry;
  };

  // Shared failure handling: returns normally to try the next provider,
  // throws to stop.
  const handleFailure = (
    index: number,
    error: unknown,
    callerSignal: AbortSignal | undefined,
  ): void => {
    if (callerSignal?.aborted) throw error;
    const { status, retriable } = classifyProviderError(error);
    record(index, status);
    if (!retriable || index === candidates.length - 1) throw error;
  };

  const loaded = new Map<number, Promise<LanguageModelV3>>();
  const modelAt = (index: number): Promise<LanguageModelV3> => {
    let model = loaded.get(index);
    if (!model) {
      model = candidates[index].load();
      loaded.set(index, model);
    }
    return model;
  };

  return {
    specificationVersion: "v3",
    provider: "openseo-failover",
    modelId: candidates[0].modelId,
    supportedUrls: {},

    async doGenerate(callOptions) {
      for (let index = 0; ; index++) {
        try {
          const model = await modelAt(index);
          const result = await model.doGenerate(callOptions);
          record(index, "ok");
          return result;
        } catch (error) {
          handleFailure(index, error, callOptions.abortSignal);
        }
      }
    },

    async doStream(callOptions: CallOptions) {
      for (let index = 0; ; index++) {
        const attempt = attemptSignal(
          callOptions.abortSignal,
          firstChunkTimeoutMs,
        );
        let reader: ReadableStreamDefaultReader<StreamPart> | undefined;
        try {
          const model = await modelAt(index);
          const result = await Promise.race([
            model.doStream({
              ...callOptions,
              abortSignal: attempt.signal,
            }),
            abortedPromise(attempt.signal),
          ]);
          reader = result.stream.getReader();
          const head = await readUntilFirstContent(reader, attempt.signal);
          attempt.clear();

          if (head.kind === "error") {
            const { retriable } = classifyProviderError(head.error);
            if (retriable && index < candidates.length - 1) {
              handleFailure(index, head.error, callOptions.abortSignal);
              await reader.cancel().catch(() => {});
              continue;
            }
            // Fail closed: hand the provider's own error chunk to the caller
            // exactly as it would have arrived without the wrapper.
            record(index, classifyProviderError(head.error).status);
          } else {
            record(index, "ok");
          }
          return {
            ...result,
            stream: replayThenPipe(
              head.buffered,
              reader,
              head.kind === "committed" && head.done,
            ),
          };
        } catch (error) {
          attempt.clear();
          await reader?.cancel().catch(() => {});
          const effective = attempt.timedOut()
            ? new FirstChunkTimeoutError("first chunk timeout")
            : error;
          handleFailure(index, effective, callOptions.abortSignal);
        }
      }
    },
  };
}
