import { GenerationError } from "./types.js";

export interface LlmCompletionInput {
  systemPrompt: string;
  userPrompt: string;
  requestId: string;
}

export interface LlmCompletionResult {
  content: string;
  model: string;
  fallbackUsed: boolean;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface LlmClient {
  completeJson(input: LlmCompletionInput): Promise<LlmCompletionResult>;
}

export interface LlmEnvConfig {
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
  OPENAI_FALLBACK_MODEL?: string;
  OPENAI_MAX_TOKENS?: string;
  OPENAI_TIMEOUT_MS?: string;
}

export interface ResolvedLlmConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  fallbackModel?: string;
  maxTokens: number;
  timeoutMs: number;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";
const MIN_MAX_TOKENS = 4096;
const DEFAULT_TIMEOUT_MS = 75_000;

export function resolveLlmConfig(env: LlmEnvConfig): ResolvedLlmConfig {
  const apiKey = env.OPENAI_API_KEY?.trim() ?? "";
  const baseUrl = (env.OPENAI_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = env.OPENAI_MODEL?.trim() || DEFAULT_MODEL;
  const fallbackModel = env.OPENAI_FALLBACK_MODEL?.trim() || undefined;
  const parsedMaxTokens = Number(env.OPENAI_MAX_TOKENS);
  const maxTokens =
    Number.isFinite(parsedMaxTokens) && parsedMaxTokens >= MIN_MAX_TOKENS
      ? Math.floor(parsedMaxTokens)
      : MIN_MAX_TOKENS;
  const parsedTimeout = Number(env.OPENAI_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout >= 1000
      ? Math.floor(parsedTimeout)
      : DEFAULT_TIMEOUT_MS;

  return {
    apiKey,
    baseUrl,
    model,
    fallbackModel: fallbackModel && fallbackModel !== model ? fallbackModel : undefined,
    maxTokens,
    timeoutMs,
  };
}

interface ChatCompletionApiResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
  };
}

function extractMessageContent(data: ChatCompletionApiResponse): string {
  const rawContent = data.choices?.[0]?.message?.content;
  if (typeof rawContent === "string") {
    return rawContent.trim();
  }
  if (Array.isArray(rawContent)) {
    return rawContent
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

export class OpenAiCompatibleLlmClient implements LlmClient {
  private readonly config: ResolvedLlmConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: ResolvedLlmConfig,
    fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  private async invokeModel(
    model: string,
    input: LlmCompletionInput,
    useJsonFormat: boolean,
  ): Promise<{ content: string; usage?: LlmCompletionResult["usage"] }> {
    if (!this.config.apiKey) {
      throw new GenerationError(
        "LLM API key is not configured (OPENAI_API_KEY missing).",
        { reason: "missing_api_key" },
        503,
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const body: Record<string, unknown> = {
        model,
        temperature: 0,
        max_tokens: this.config.maxTokens,
        messages: [
          { role: "system", content: input.systemPrompt },
          { role: "user", content: input.userPrompt },
        ],
      };
      if (useJsonFormat) {
        body.response_format = { type: "json_object" };
      }

      const fetchFn = this.fetchImpl;
      const response = await fetchFn(`${this.config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const responseText = await response.text();
      if (!response.ok) {
        // Some OpenAI-compatible models reject response_format: json_object with HTTP 400.
        if (response.status === 400 && useJsonFormat && /response_format|json_object/i.test(responseText)) {
          return this.invokeModel(model, input, false);
        }
        throw new GenerationError(
          `Upstream LLM request failed with status ${response.status}.`,
          {
            model,
            upstreamStatus: response.status,
            upstreamSnippet: responseText.slice(0, 300),
          },
          502,
        );
      }

      let parsed: ChatCompletionApiResponse;
      try {
        parsed = JSON.parse(responseText) as ChatCompletionApiResponse;
      } catch {
        throw new GenerationError("Upstream LLM returned non-JSON HTTP response.", {
          model,
          upstreamSnippet: responseText.slice(0, 300),
        });
      }

      const content = extractMessageContent(parsed);
      if (!content) {
        throw new GenerationError("Upstream LLM returned empty completion content.", {
          model,
          finishReason: parsed.choices?.[0]?.finish_reason,
        });
      }

      return {
        content,
        usage: parsed.usage
          ? {
              promptTokens: parsed.usage.prompt_tokens,
              completionTokens: parsed.usage.completion_tokens,
              totalTokens: parsed.usage.total_tokens,
            }
          : undefined,
      };
    } catch (err) {
      if (err instanceof GenerationError) {
        throw err;
      }
      if (err instanceof Error && err.name === "AbortError") {
        throw new GenerationError(
          `Upstream LLM timed out after ${this.config.timeoutMs}ms.`,
          { model, reason: "timeout" },
          504,
        );
      }
      throw new GenerationError(
        "Failed to reach upstream LLM service.",
        { model, reason: err instanceof Error ? err.message : String(err) },
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async completeJson(input: LlmCompletionInput): Promise<LlmCompletionResult> {
    try {
      const primary = await this.invokeModel(this.config.model, input, true);
      return {
        content: primary.content,
        model: this.config.model,
        fallbackUsed: false,
        usage: primary.usage,
      };
    } catch (primaryErr) {
      if (!this.config.fallbackModel) {
        throw primaryErr;
      }
      // Do not retry fallback on missing API key
      if (primaryErr instanceof GenerationError && primaryErr.statusCode === 503) {
        throw primaryErr;
      }

      try {
        const fallback = await this.invokeModel(this.config.fallbackModel, input, true);
        return {
          content: fallback.content,
          model: this.config.fallbackModel,
          fallbackUsed: true,
          usage: fallback.usage,
        };
      } catch (fallbackErr) {
        throw new GenerationError(
          "Handover generation failed on both primary and fallback models.",
          {
            primaryModel: this.config.model,
            fallbackModel: this.config.fallbackModel,
            primaryError: primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
            primaryDetails: primaryErr instanceof GenerationError ? primaryErr.details : undefined,
            fallbackError: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
            fallbackDetails:
              fallbackErr instanceof GenerationError ? fallbackErr.details : undefined,
          },
          502,
        );
      }
    }
  }
}
