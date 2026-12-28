import type { LlmClient } from "./llm.js";
import type { Logger } from "./logger.js";
import { parseAndFilterProse } from "./prose.js";
import { buildHandoverPrompts } from "./prompt.js";
import { computeShiftWindow, partitionEvents } from "./temporal.js";
import { GenerationError, ValidationError, type HandoverResponse } from "./types.js";
import { validateHandoverRequest } from "./validation.js";
import { buildAllowedSourceMap, verifyAndAssembleHandover } from "./verifier.js";

export interface HandoverDependencies {
  llm: LlmClient;
  logger: Logger;
  requestId: string;
}

function generateNonce(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  }
  return Math.random().toString(36).slice(2, 14);
}

export async function generateHandover(
  rawBody: unknown,
  deps: HandoverDependencies,
): Promise<HandoverResponse> {
  const startedAt = Date.now();
  const { llm, logger, requestId } = deps;

  let req;
  try {
    req = validateHandoverRequest(rawBody);
  } catch (err) {
    logger.warn("handover.validation_error", {
      requestId,
      latencyMs: Date.now() - startedAt,
      outcome: "rejected_4xx",
      errorCode: err instanceof ValidationError ? err.code : "VALIDATION_ERROR",
      reason: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  const baseLog = {
    requestId,
    hotelId: req.hotel.id,
    hotelName: req.hotel.name,
    morningDate: req.morningDate,
    timezone: req.hotel.timezone,
  };

  logger.info("handover.request", {
    ...baseLog,
    eventsTotal: req.events.length,
    proseLength: req.proseText.length,
  });

  // Short-circuit empty feed: never claim "all clear".
  if (req.events.length === 0 && req.proseText.trim().length === 0) {
    const emptyResponse: HandoverResponse = {
      morningDate: req.morningDate,
      items: [],
      sources: {},
      warnings: ["No input received; verify the feed."],
    };
    logger.warn("handover.empty_feed", {
      ...baseLog,
      latencyMs: Date.now() - startedAt,
      outcome: "empty_feed_warning",
      reason: "Both events array and proseText were empty.",
    });
    return emptyResponse;
  }

  const window = computeShiftWindow(req.morningDate, req.hotel.timezone);
  const partitionedEvents = partitionEvents(req.events, window);
  const eventIds = new Set(req.events.map((e) => e.id));
  const parsedProse = parseAndFilterProse(req.proseText, req.morningDate, eventIds);

  const pipelineWarnings: string[] = [];
  if (parsedProse.hasUndatedProse) {
    pipelineWarnings.push(
      "Free-text log contained undated entries; included without shift-date cutoff filtering — verify timing.",
    );
  }

  logger.info("handover.filtered", {
    ...baseLog,
    cutoffLocalLabel: window.cutoffLocalLabel,
    eventsInWindow: partitionedEvents.inWindowEvents.length,
    eventsTonight: partitionedEvents.tonightEvents.length,
    eventsPrior: partitionedEvents.priorEvents.length,
    eventsExcludedFuture: partitionedEvents.excludedFutureEvents.length,
    proseChunksInWindow: parsedProse.inWindowChunks.length,
    proseChunksExcludedFuture: parsedProse.excludedFutureChunks.length,
  });

  // If all supplied records are after the requested 07:00 cutoff, return warning instead of "all clear".
  if (
    partitionedEvents.inWindowEvents.length === 0 &&
    parsedProse.inWindowChunks.length === 0
  ) {
    const excludedCount =
      partitionedEvents.excludedFutureEvents.length + parsedProse.excludedFutureChunks.length;
    const response: HandoverResponse = {
      morningDate: req.morningDate,
      items: [],
      sources: {},
      warnings: [
        `No input records on or before ${window.cutoffLocalLabel} (${excludedCount} later record(s) excluded); verify the selected morning date or feed.`,
      ],
    };
    logger.warn("handover.no_in_window_records", {
      ...baseLog,
      latencyMs: Date.now() - startedAt,
      eventsExcludedFuture: partitionedEvents.excludedFutureEvents.length,
      proseChunksExcludedFuture: parsedProse.excludedFutureChunks.length,
      outcome: "no_in_window_records",
      reason: "All supplied records occurred after the 07:00 shift cutoff.",
    });
    return response;
  }

  const allowedSources = buildAllowedSourceMap(
    partitionedEvents.inWindowEvents,
    parsedProse.inWindowChunks,
  );

  const prompts = buildHandoverPrompts({
    hotel: req.hotel,
    window,
    inWindowEvents: partitionedEvents.inWindowEvents,
    inWindowProseChunks: parsedProse.inWindowChunks,
    nonce: generateNonce(),
  });

  try {
    const completion = await llm.completeJson({
      systemPrompt: prompts.systemPrompt,
      userPrompt: prompts.userPrompt,
      requestId,
    });

    const verified = verifyAndAssembleHandover({
      morningDate: req.morningDate,
      timezone: req.hotel.timezone,
      rawModelOutput: completion.content,
      allowedSources,
      inWindowEvents: partitionedEvents.inWindowEvents,
      inWindowProseChunks: parsedProse.inWindowChunks,
      pipelineWarnings,
    });

    logger.info("handover.completed", {
      ...baseLog,
      model: completion.model,
      fallbackUsed: completion.fallbackUsed,
      usage: completion.usage,
      itemCount: verified.items.length,
      sourceCount: Object.keys(verified.sources).length,
      warningCount: verified.warnings.length,
      latencyMs: Date.now() - startedAt,
      outcome: "success",
    });

    return verified;
  } catch (err) {
    logger.error("handover.generation_error", {
      ...baseLog,
      latencyMs: Date.now() - startedAt,
      outcome: "failed_5xx",
      errorCode: err instanceof GenerationError ? err.code : "UNEXPECTED_ERROR",
      reason: err instanceof Error ? err.message : String(err),
      details: err instanceof GenerationError ? err.details : undefined,
    });
    if (err instanceof GenerationError) {
      throw err;
    }
    throw new GenerationError("Unexpected failure while generating handover.", {
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}
