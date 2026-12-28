import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { generateHandover } from "./handover.js";
import {
  OpenAiCompatibleLlmClient,
  resolveLlmConfig,
  type LlmClient,
  type LlmEnvConfig,
} from "./llm.js";
import { createJsonLogger, type Logger } from "./logger.js";
import { SAMPLE_DATASET } from "./sample-data.js";
import { HttpError } from "./types.js";

export interface AppBindings extends LlmEnvConfig {
  ASSETS?: {
    fetch: (request: Request) => Promise<Response>;
  };
}

export interface CreateAppOptions {
  llmClient?: LlmClient;
  llmFactory?: (env: LlmEnvConfig) => LlmClient;
  logger?: Logger;
  defaultEnv?: LlmEnvConfig;
}

function getRequestId(headerValue: string | undefined): string {
  const cleaned = headerValue?.trim();
  if (cleaned && cleaned.length <= 128) {
    return cleaned;
  }
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createApp(options: CreateAppOptions = {}): Hono<{ Bindings: AppBindings }> {
  const app = new Hono<{ Bindings: AppBindings }>();
  const logger = options.logger ?? createJsonLogger();

  app.get("/favicon.ico", (c) => {
    return c.body(null, 204);
  });

  app.get("/health", (c) => {
    return c.json({
      status: "ok",
      service: "vouch-night-shift-handover",
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/api/sample", (c) => {
    return c.json(SAMPLE_DATASET);
  });

  app.post("/handover", async (c) => {
    const requestId = getRequestId(c.req.header("x-request-id"));
    c.header("X-Request-Id", requestId);

    const rawText = await c.req.text();
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      logger.warn("handover.validation_error", {
        requestId,
        outcome: "rejected_4xx",
        errorCode: "INVALID_JSON",
        reason: "Malformed JSON request body.",
      });
      return c.json(
        {
          error: "INVALID_JSON",
          message: "Request body must be valid JSON.",
          requestId,
        },
        400,
      );
    }

    const runtimeEnv: LlmEnvConfig = {
      ...options.defaultEnv,
      ...(c.env ?? {}),
    };

    const llm: LlmClient =
      options.llmClient ??
      (options.llmFactory
        ? options.llmFactory(runtimeEnv)
        : new OpenAiCompatibleLlmClient(resolveLlmConfig(runtimeEnv)));

    try {
      const result = await generateHandover(parsedBody, {
        llm,
        logger,
        requestId,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof HttpError) {
        return c.json(
          {
            error: err.code,
            message: err.message,
            details: err.details,
            requestId,
          },
          err.statusCode as ContentfulStatusCode,
        );
      }

      logger.error("handover.unexpected_error", {
        requestId,
        outcome: "failed_5xx",
        errorCode: "INTERNAL_ERROR",
        reason: err instanceof Error ? err.message : String(err),
      });
      return c.json(
        {
          error: "INTERNAL_ERROR",
          message: "An unexpected server error occurred.",
          requestId,
        },
        500,
      );
    }
  });

  return app;
}
