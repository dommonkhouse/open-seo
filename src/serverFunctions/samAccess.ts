import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  getOptionalEnvValue,
  isHostedServerAuthMode,
} from "@/server/lib/runtime-env";
import { requireProjectContext } from "@/serverFunctions/middleware";
import { AI_PROVIDER_KEY_ENV_VARS } from "@/shared/ai-provider-keys";

const AI_PROVIDER_KEY_MISSING_MESSAGE =
  "No AI provider key is set for this deployment yet. Add ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY to your environment, restart OpenSEO, then confirm here.";

const projectScopedSchema = z.object({ projectId: z.string().min(1) });

type SamAccessStatus = {
  enabled: boolean;
  errorMessage: string | null;
};

// Gates the in-app AI agent (SAM) on at least one LLM provider key being
// configured, the same way backlinks/AI-search gate on their DataForSEO
// subscriptions. Hosted deployments always have the key provisioned, so only
// self-hosted is checked.
export const getSamAccessSetupStatus = createServerFn({ method: "GET" })
  .middleware(requireProjectContext)
  .validator(projectScopedSchema)
  .handler(async (): Promise<SamAccessStatus> => {
    if (await isHostedServerAuthMode()) {
      return { enabled: true, errorMessage: null };
    }

    const values = await Promise.all(
      AI_PROVIDER_KEY_ENV_VARS.map((name) => getOptionalEnvValue(name)),
    );
    const enabled = values.some((value) => Boolean(value?.trim()));
    return {
      enabled,
      errorMessage: enabled ? null : AI_PROVIDER_KEY_MISSING_MESSAGE,
    };
  });
