// Env vars that each enable one LLM provider for the in-app chat agents (SAM +
// onboarding) on a self-hosted deployment. Any one of them is enough to turn
// SAM on; when several are set they form an ordered failover chain (see
// src/server/lib/openrouter.ts). Hosted deployments only use OpenRouter.
export const AI_PROVIDER_KEY_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_FALLBACK_API_KEY",
  "GEMINI_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

export function configuredAiProviderKeys(
  get: (name: string) => string | undefined,
): string[] {
  return AI_PROVIDER_KEY_ENV_VARS.filter((name) => Boolean(get(name)?.trim()));
}
