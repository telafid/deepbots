import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatOpenAI } from "@langchain/openai";
import type { Config } from "../config/env.ts";
import { resolveKnownSecret, type SecretCache } from "../policy/secret-cache.ts";
import { costCapturingFetch } from "../telemetry/cost.ts";

/**
 * Chat model through the OpenAI-compatible gateway. `override` is a bot's own model name.
 * The API key is the `OPENAI_API_KEY` secret, resolved by the config module.
 */
export function createModel(cfg: Config, secretCache: SecretCache, override?: string, env?: NodeJS.ProcessEnv): BaseChatModel {
  return new ChatOpenAI({
    model: override || cfg.modelName,
    apiKey: resolveKnownSecret("secret:OPENAI_API_KEY", env, secretCache),
    // The custom fetch records the gateway's per-call cost (x-litellm-response-cost) for the spans.
    configuration: { baseURL: cfg.openaiBaseUrl, fetch: costCapturingFetch },
  });
}
