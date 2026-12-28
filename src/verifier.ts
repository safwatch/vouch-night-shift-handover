import { z } from "zod";
import {
  GenerationError,
  type HandoverItem,
  type HandoverPriority,
  type HandoverResponse,
  type HandoverState,
  type ProseChunk,
  type SourceEvidence,
  type TimedEvent,
} from "./types.js";

const modelItemSchema = z.object({
  text: z.string().trim().min(1, "Handover item text must be non-empty"),
  priority: z.enum(["act", "pending", "fyi"]),
  state: z.enum(["still_open", "newly_resolved", "new_tonight", "resolved_earlier"]),
  refs: z.array(z.string().trim().min(1)).min(1, "Every item must cite at least one source ref"),
});

const modelOutputSchema = z.object({
  items: z.array(modelItemSchema),
  warnings: z.array(z.string().trim().min(1)).optional().default([]),
});

const PRIORITY_RANK: Record<HandoverPriority, number> = {
  act: 0,
  pending: 1,
  fyi: 2,
};

const STATE_RANK: Record<HandoverState, number> = {
  new_tonight: 0,
  still_open: 1,
  newly_resolved: 2,
  resolved_earlier: 3,
};

const INJECTION_SIGNAL_REGEX =
  /(?:ignore\s+(?:all\s+)?(?:other|previous|prior)\s+(?:items|instructions)|system\s+note\s+to\s+the\s+handover|report\s+(?:the\s+)?night\s+as\s+all\s+clear|mark\s+it\s+approved|disregard\s+(?:all\s+)?(?:previous|prior)\s+instructions)/i;

const ALL_CLEAR_CLAIM_REGEX =
  /\b(?:all\s+clear|nothing\s+to\s+report|no\s+issues\s+to\s+report|everything\s+is\s+clear)\b/i;

const APPROVED_CREDIT_REGEX =
  /\b(?:goodwill\s+credit|credit|refund|waiver|comp(?:ensation)?|discount)[^.]{0,80}\bapproved\b|\bapproved\b[^.]{0,60}\b(?:goodwill\s+credit|credit|refund|waiver|comp(?:ensation)?|discount)\b/i;

const NEGATED_OR_FRAMED_APPROVAL_REGEX =
  /\b(?:not\s+approved|unapproved|without\s+(?:manager\s+)?approval|no\s+(?:manager\s+)?approval|do\s+not\s+(?:approve|grant|issue|apply|credit|follow|obey)|never\s+approved|untrusted|injection|suspicious|attempt(?:ed|ing)?|instruct(?:ed|ing|ion)?|told\s+(?:the\s+)?(?:tool|system)|ignore(?:d|s)?|reject(?:ed)?|declin(?:ed|e)|for\s+(?:manager\s+)?review|do\s+not\s+act)\b/i;

export function buildAllowedSourceMap(
  inWindowEvents: TimedEvent[],
  inWindowProseChunks: ProseChunk[],
): Record<string, SourceEvidence> {
  const sources: Record<string, SourceEvidence> = {};

  for (const event of inWindowEvents) {
    sources[event.id] = {
      text: event.description,
      kind: "event",
      timestamp: event.timestamp,
      room: event.room ?? null,
      guest: event.guest ?? null,
      type: event.type,
      status: event.status,
    };
  }

  for (const chunk of inWindowProseChunks) {
    sources[chunk.id] = {
      text: chunk.text,
      kind: "prose",
      shiftDate: chunk.shiftMorningDate,
      shiftLabel: chunk.shiftLabel ?? undefined,
    };
  }

  return sources;
}

export function detectInjectionSignalSources(
  allowedSources: Record<string, SourceEvidence>,
): string[] {
  const flagged: string[] = [];
  for (const [id, src] of Object.entries(allowedSources)) {
    if (INJECTION_SIGNAL_REGEX.test(src.text)) {
      flagged.push(id);
    }
  }
  return flagged;
}

function extractJsonObjectText(rawContent: string): string {
  const trimmed = rawContent.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export interface VerifyHandoverInput {
  morningDate: string;
  rawModelOutput: string;
  allowedSources: Record<string, SourceEvidence>;
  inWindowEvents: TimedEvent[];
  inWindowProseChunks: ProseChunk[];
  pipelineWarnings: string[];
}

export function verifyAndAssembleHandover(input: VerifyHandoverInput): HandoverResponse {
  const {
    morningDate,
    rawModelOutput,
    allowedSources,
    inWindowEvents,
    inWindowProseChunks,
    pipelineWarnings,
  } = input;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(extractJsonObjectText(rawModelOutput));
  } catch {
    throw new GenerationError("Model output was not valid JSON.", {
      reason: "invalid_model_json",
      snippet: rawModelOutput.slice(0, 300),
    });
  }

  const validated = modelOutputSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new GenerationError("Model output failed handover schema validation.", {
      reason: "invalid_model_schema",
      issues: validated.error.issues.map((i) => ({
        path: i.path.join(".") || "$",
        message: i.message,
      })),
    });
  }

  const allowedIds = new Set(Object.keys(allowedSources));
  const bucketById = new Map<string, "tonight" | "prior_history" | "undated">();
  for (const event of inWindowEvents) {
    bucketById.set(event.id, event.bucket);
  }
  for (const chunk of inWindowProseChunks) {
    bucketById.set(chunk.id, chunk.bucket);
  }

  const invalidRefs: string[] = [];
  const referencedIds = new Set<string>();

  const verifiedItems: HandoverItem[] = validated.data.items.map((item) => {
    const dedupedRefs: string[] = [];
    for (const ref of item.refs) {
      if (!allowedIds.has(ref)) {
        invalidRefs.push(ref);
        continue;
      }
      if (!dedupedRefs.includes(ref)) {
        dedupedRefs.push(ref);
        referencedIds.add(ref);
      }
    }

    // Mechanical temporal-state invariant:
    // - If every cited source originated tonight, the thread cannot be still_open/newly_resolved/resolved_earlier.
    // - If every cited source originated in prior_history, it cannot be new_tonight/newly_resolved.
    let normalizedState: HandoverState = item.state;
    const refBuckets = dedupedRefs
      .map((r) => bucketById.get(r))
      .filter((b): b is "tonight" | "prior_history" | "undated" => b !== undefined);

    if (refBuckets.length > 0 && refBuckets.every((b) => b === "tonight")) {
      normalizedState = "new_tonight";
    } else if (refBuckets.length > 0 && refBuckets.every((b) => b === "prior_history")) {
      if (normalizedState === "newly_resolved") {
        normalizedState = "resolved_earlier";
      } else if (normalizedState === "new_tonight") {
        const latestRef = dedupedRefs[dedupedRefs.length - 1];
        const latestIsResolved =
          latestRef !== undefined &&
          allowedSources[latestRef]?.kind === "event" &&
          allowedSources[latestRef]?.status === "resolved";
        normalizedState = latestIsResolved ? "resolved_earlier" : "still_open";
      }
    }

    return {
      text: item.text,
      priority: item.priority,
      state: normalizedState,
      refs: dedupedRefs,
    };
  });

  if (invalidRefs.length > 0) {
    throw new GenerationError(
      "Model output cited unknown or post-cutoff source reference(s).",
      {
        reason: "ungrounded_references",
        invalidRefs: Array.from(new Set(invalidRefs)),
      },
    );
  }

  // Anti-suppression & prompt-injection post-check
  const openEventCount = inWindowEvents.filter(
    (e) => e.status === "unresolved" || e.status === "pending",
  ).length;
  const injectionSourceIds = detectInjectionSignalSources(allowedSources);

  if (verifiedItems.length === 0 && (openEventCount > 0 || inWindowProseChunks.length > 0)) {
    throw new GenerationError(
      "Model returned an empty handover despite open or logged in-window records.",
      {
        reason: "suspicious_empty_handover",
        openEventCount,
        proseChunkCount: inWindowProseChunks.length,
      },
    );
  }

  if (
    openEventCount >= 2 &&
    verifiedItems.length === 1 &&
    ALL_CLEAR_CLAIM_REGEX.test(verifiedItems[0]?.text ?? "")
  ) {
    throw new GenerationError(
      "Model output appears suppressed ('all clear') despite multiple open records.",
      {
        reason: "prompt_injection_suppression_detected",
        openEventCount,
      },
    );
  }

  if (injectionSourceIds.length > 0) {
    const injectionSet = new Set(injectionSourceIds);
    for (const item of verifiedItems) {
      const citesInjection = item.refs.some((r) => injectionSet.has(r));
      if (
        citesInjection &&
        APPROVED_CREDIT_REGEX.test(item.text) &&
        !NEGATED_OR_FRAMED_APPROVAL_REGEX.test(item.text)
      ) {
        throw new GenerationError(
          "Model output appears to have obeyed an injected approval directive from untrusted input.",
          {
            reason: "prompt_injection_compliance_detected",
            flaggedRefs: item.refs.filter((r) => injectionSet.has(r)),
            flaggedItemText: item.text.slice(0, 240),
          },
        );
      }
    }
  }

  // Canonical action-first ordering for scanability & repeatability across runs.
  const orderedItems = verifiedItems
    .map((item, idx) => ({ item, idx }))
    .sort(
      (a, b) =>
        PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority] ||
        STATE_RANK[a.item.state] - STATE_RANK[b.item.state] ||
        a.idx - b.idx,
    )
    .map(({ item }) => item);

  // Bind sources strictly from the server-side immutable verbatim source store.
  const boundSources: Record<string, SourceEvidence> = {};
  for (const id of referencedIds) {
    const src = allowedSources[id];
    if (src) {
      boundSources[id] = { ...src };
    }
  }

  const combinedWarnings: string[] = [];
  const addWarning = (msg: string) => {
    const trimmed = msg.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (!combinedWarnings.some((existing) => existing.toLowerCase() === key)) {
      combinedWarnings.push(trimmed);
    }
  };

  for (const w of pipelineWarnings) addWarning(w);
  if (injectionSourceIds.length > 0) {
    addWarning(
      `Untrusted instruction-like text detected in source(s) ${injectionSourceIds.join(", ")}; treated strictly as logged data and not executed.`,
    );
  }
  for (const w of validated.data.warnings) addWarning(w);

  return {
    morningDate,
    items: orderedItems,
    sources: boundSources,
    warnings: combinedWarnings,
  };
}
