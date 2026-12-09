import {
  createOpenRouter,
  type LanguageModelV3,
} from "@openrouter/ai-sdk-provider";
import {
  getOptionalEnvValue,
  getRequiredEnvValue,
  isHostedServerAuthMode,
} from "@/server/lib/runtime-env";
import {
  createFailoverModel,
  type FailoverCandidate,
} from "@/server/lib/llm-failover";

// OpenRouter model slug used for the in-app chat agents (onboarding + SAM).
// Override with OPENROUTER_MODEL to swap models without a code change.
const DEFAULT_CHAT_AGENT_MODEL = "minimax/minimax-m3";

/**
 * Returns the AI SDK LanguageModel for the chat agents. `usage: { include: true }`
 * turns on OpenRouter usage accounting so each response carries its real USD
 * cost (providerMetadata.openrouter.usage.cost) — which we meter against the
 * shared usage-credit pool. `provider.order` prefers Together, then Atlas
 * Cloud (fp8); `zdr: true` restricts routing to Zero-Data-Retention endpoints
 * (prompts are never retained), which is the actual constraint — it excludes
 * MiniMax first-party without a hand-maintained allowlist. The account also
 * enforces this ("Non-frontier requires ZDR" data policy); the request-level
 * flag is belt-and-braces so the constraint survives a dashboard change.
 * Fallbacks stay on within the ZDR set because pinning providers caused a
 * prod outage (Jul 2026: Together upstream-rate-limited m3 and every chat
 * turn 429'd); as of Jul 2026 the ZDR set for m3 is Together/AtlasCloud/
 * Novita/Parasail at the same price plus Morph at 2x output as a last resort.
 *
 * `reasoning` turns on OpenRouter's reasoning-token channel so the model's
 * chain-of-thought comes back as a separate reasoning stream instead of
 * leaking into the visible answer text (MiniMax M3 otherwise dumps its
 * `<think>` trace inline). `effort: "medium"` is OpenRouter's default —
 * stated explicitly only because the SDK type requires one once the channel
 * is configured.
 */
export async function getChatAgentModel(): Promise<LanguageModelV3> {
  // Self-hosted: ordered failover across whichever provider keys are set.
  // Hosted keeps the single metered OpenRouter model below, unchanged.
  if (!(await isHostedServerAuthMode())) {
    const values = new Map<string, string | undefined>();
    for (const name of SELF_HOST_LLM_ENV_VARS) {
      values.set(name, await getOptionalEnvValue(name));
    }
    return buildSelfHostChatAgentModel((name) => values.get(name));
  }
  const apiKey = await getRequiredEnvValue("OPENROUTER_API_KEY");
  const modelId = await getOptionalEnvValue("OPENROUTER_MODEL");
  return buildChatAgentModel(apiKey, modelId);
}

/**
 * Synchronous variant for callers that already hold the env values. Think's
 * `getModel()` hook is sync and runs on every turn, so the SAM agent reads the
 * key/model from its DO env and builds the model here.
 */
export function buildChatAgentModel(
  apiKey: string,
  modelId?: string,
): LanguageModelV3 {
  return createOpenRouter({ apiKey })(modelId ?? DEFAULT_CHAT_AGENT_MODEL, {
    usage: { include: true },
    reasoning: { effort: "medium" },
    provider: {
      order: ["together", "atlas-cloud/fp8"],
      zdr: true,
      allow_fallbacks: true,
    },
  });
}

// Self-hosted defaults; each is overridable per provider via env.
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";
const DEFAULT_OPENAI_MODEL = "gpt-5.4-mini";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";

const SELF_HOST_LLM_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "OPENAI_API_KEY",
  "OPENAI_FALLBACK_API_KEY",
  "OPENAI_MODEL",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
] as const;

type EnvLookup = (name: string) => string | undefined;

/**
 * Ordered provider chain for self-hosted deployments, built from whichever
 * keys are set (an unset key simply drops that provider from the chain):
 * Anthropic → OpenAI → OpenAI fallback key → Gemini (AI Studio) → OpenRouter.
 * OpenRouter is only used when OPENROUTER_API_KEY is explicitly set. OpenAI
 * uses the stateless Chat Completions API so a turn can move between the two
 * OpenAI keys without referencing stored Responses items from the other one.
 * OPENAI_MODEL applies to both OpenAI keys.
 *
 * Provider SDKs are dynamic imports: they must stay out of the worker's eager
 * startup graph (128 MB isolate limit, enforced by
 * vite-plugin-lean-worker-bundle.ts), and hosted mode never loads them.
 */
export function selfHostChatAgentCandidates(
  env: EnvLookup,
): FailoverCandidate[] {
  const get = (name: string) => env(name)?.trim() || undefined;
  const candidates: FailoverCandidate[] = [];

  const anthropicKey = get("ANTHROPIC_API_KEY");
  if (anthropicKey) {
    const modelId = get("ANTHROPIC_MODEL") ?? DEFAULT_ANTHROPIC_MODEL;
    candidates.push({
      provider: "anthropic-ultra",
      modelId,
      load: async () => {
        const { createAnthropic } = await import("@ai-sdk/anthropic");
        return createAnthropic({ apiKey: anthropicKey })(modelId);
      },
    });
  }

  const openAiModel = get("OPENAI_MODEL") ?? DEFAULT_OPENAI_MODEL;
  const openAiChat = (apiKey: string) => async () => {
    const { createOpenAI } = await import("@ai-sdk/openai");
    return createOpenAI({ apiKey }).chat(openAiModel);
  };
  const openAiKey = get("OPENAI_API_KEY");
  if (openAiKey) {
    candidates.push({
      provider: "openai-dom4",
      modelId: openAiModel,
      load: openAiChat(openAiKey),
    });
  }
  const openAiFallbackKey = get("OPENAI_FALLBACK_API_KEY");
  if (openAiFallbackKey) {
    candidates.push({
      provider: "openai-dom2",
      modelId: openAiModel,
      load: openAiChat(openAiFallbackKey),
    });
  }

  const geminiKey = get("GEMINI_API_KEY");
  if (geminiKey) {
    const modelId = get("GEMINI_MODEL") ?? DEFAULT_GEMINI_MODEL;
    candidates.push({
      provider: "gemini-aistudio",
      modelId,
      load: async () => {
        const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
        return createGoogleGenerativeAI({ apiKey: geminiKey })(modelId);
      },
    });
  }

  const openRouterKey = get("OPENROUTER_API_KEY");
  if (openRouterKey) {
    const model = buildChatAgentModel(openRouterKey, get("OPENROUTER_MODEL"));
    candidates.push({
      provider: "openrouter",
      modelId: model.modelId,
      load: async () => model,
    });
  }

  return candidates;
}

/**
 * Self-hosted chat model: the failover chain above. Hosted deployments never
 * reach this — they keep the single metered OpenRouter model.
 */
export function buildSelfHostChatAgentModel(env: EnvLookup): LanguageModelV3 {
  const candidates = selfHostChatAgentCandidates(env);
  if (candidates.length === 0) {
    throw new Error(
      "No AI provider key is configured for the chat agents. Set ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENAI_FALLBACK_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY.",
    );
  }
  return createFailoverModel(candidates);
}
