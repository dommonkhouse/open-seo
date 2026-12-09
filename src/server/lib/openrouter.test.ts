import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSelfHostChatAgentModel,
  getChatAgentModel,
  selfHostChatAgentCandidates,
} from "@/server/lib/openrouter";

// Placeholder values only; no network calls are made in these tests.
const ALL_KEYS: Record<string, string> = {
  ANTHROPIC_API_KEY: "test-anthropic",
  OPENAI_API_KEY: "test-openai-primary",
  OPENAI_FALLBACK_API_KEY: "test-openai-fallback",
  GEMINI_API_KEY: "test-gemini",
  OPENROUTER_API_KEY: "test-openrouter",
};

const lookup = (env: Record<string, string>) => (name: string) => env[name];

const summary = (env: Record<string, string>) =>
  selfHostChatAgentCandidates(lookup(env)).map((c) => [c.provider, c.modelId]);

describe("selfHostChatAgentCandidates", () => {
  it("orders every configured provider with the default models", () => {
    expect(summary(ALL_KEYS)).toEqual([
      ["anthropic-ultra", "claude-sonnet-4-6"],
      ["openai-dom4", "gpt-5.4-mini"],
      ["openai-dom2", "gpt-5.4-mini"],
      ["gemini-aistudio", "gemini-3.5-flash"],
      ["openrouter", "minimax/minimax-m3"],
    ]);
  });

  it("drops providers whose key is missing or blank, and only adds OpenRouter when its key is set", () => {
    expect(
      summary({
        ANTHROPIC_API_KEY: "   ",
        OPENAI_FALLBACK_API_KEY: "test-openai-fallback",
        GEMINI_API_KEY: "test-gemini",
      }),
    ).toEqual([
      ["openai-dom2", "gpt-5.4-mini"],
      ["gemini-aistudio", "gemini-3.5-flash"],
    ]);
  });

  it("applies per-provider model overrides", () => {
    expect(
      summary({
        ...ALL_KEYS,
        ANTHROPIC_MODEL: "claude-haiku-4-5",
        OPENAI_MODEL: "gpt-5.4",
        GEMINI_MODEL: "gemini-3.5-pro",
        OPENROUTER_MODEL: "some/model",
      }),
    ).toEqual([
      ["anthropic-ultra", "claude-haiku-4-5"],
      ["openai-dom4", "gpt-5.4"],
      ["openai-dom2", "gpt-5.4"],
      ["gemini-aistudio", "gemini-3.5-pro"],
      ["openrouter", "some/model"],
    ]);
  });

  it("lazily loads each provider's native SDK (OpenAI via stateless Chat Completions)", async () => {
    const models = await Promise.all(
      selfHostChatAgentCandidates(lookup(ALL_KEYS)).map((c) => c.load()),
    );
    expect(models.map((m) => [m.provider, m.modelId])).toEqual([
      ["anthropic.messages", "claude-sonnet-4-6"],
      ["openai.chat", "gpt-5.4-mini"],
      ["openai.chat", "gpt-5.4-mini"],
      ["google.generative-ai", "gemini-3.5-flash"],
      ["openrouter", "minimax/minimax-m3"],
    ]);
  });

  it("refuses to build with no provider key", () => {
    expect(() => buildSelfHostChatAgentModel(lookup({}))).toThrow(
      /No AI provider key/,
    );
  });
});

describe("getChatAgentModel", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("hosted mode keeps the single metered OpenRouter model even when other keys are set", async () => {
    for (const [name, value] of Object.entries(ALL_KEYS)) {
      vi.stubEnv(name, value);
    }
    vi.stubEnv("AUTH_MODE", "hosted");

    const model = await getChatAgentModel();

    expect(model.provider).toBe("openrouter");
    expect(model.modelId).toBe("minimax/minimax-m3");
  });

  it("hosted mode still requires OPENROUTER_API_KEY", async () => {
    vi.stubEnv("AUTH_MODE", "hosted");
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic");

    await expect(getChatAgentModel()).rejects.toThrow(/OPENROUTER_API_KEY/);
  });

  it.each(["cloudflare_access", "local_noauth"])(
    "%s mode uses the failover chain, led by Anthropic",
    async (mode) => {
      vi.stubEnv("AUTH_MODE", mode);
      vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic");
      vi.stubEnv("GEMINI_API_KEY", "test-gemini");
      vi.stubEnv("OPENROUTER_API_KEY", "");

      const model = await getChatAgentModel();

      expect(model.provider).toBe("openseo-failover");
      expect(model.modelId).toBe("claude-sonnet-4-6");
    },
  );
});
