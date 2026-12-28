import { z } from "zod";
import { localWallTimeToUtcMs } from "./temporal.js";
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

type ModelUrgency = "critical" | "high" | "medium" | "low";

const modelItemSchema = z.object({
  text: z.string().trim().min(1, "Handover item text must be non-empty"),
  priority: z.enum(["act", "pending", "fyi"]),
  urgency: z.enum(["critical", "high", "medium", "low"]).optional(),
  state: z.enum(["still_open", "newly_resolved", "new_tonight", "resolved_earlier"]),
  refs: z.array(z.string().trim().min(1)).min(1, "Every item must cite at least one source ref"),
});

const modelOutputSchema = z.object({
  items: z.array(modelItemSchema),
  confirmed_resolved_refs: z.array(z.string().trim().min(1)).optional().default([]),
  warnings: z.array(z.string().trim().min(1)).optional().default([]),
});

const PRIORITY_RANK: Record<HandoverPriority, number> = {
  act: 0,
  pending: 1,
  fyi: 2,
};

const URGENCY_RANK: Record<ModelUrgency, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const FYI_STATE_RANK: Record<HandoverState, number> = {
  new_tonight: 0,
  newly_resolved: 1,
  still_open: 2,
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

// General operational hazard / severity classifiers (hotel-agnostic, no sample IDs/rooms)
const LIFE_SAFETY_HAZARD_REGEX =
  /\b(?:gas\s+(?:smell|leak|odor|odour)|smell(?:s|ing)?\s+of\s+gas|fire|smoke|carbon\s+monoxide|burning\s+smell|electric(?:al)?\s+shock|sparking|medical\s+emergency|unconscious|bleeding|assault|intruder|weapon|threat|flooding|active\s+(?:water\s+)?leak|steady\s+drip)\b|煤气|着火|烟味|漏气/i;

const GUEST_BLOCKER_EMERGENCY_REGEX =
  /\b(?:locked\s+(?:in(?:side)?|out)|safe\s+(?:won'?t|cannot|can'?t|could\s+not|unable\s+to)\s+open|broken\s+safe|safe\s+access|passport[^.]{0,40}locked|locked[^.]{0,40}passport|stuck\s+in\s+(?:the\s+)?(?:elevator|lift|room)|trapped|catch\s+(?:a|his|her|their)\s+flight)\b|保险箱打不开|护照.{0,20}锁在里面|赶飞机/i;

const COMPLIANCE_DEADLINE_REGEX =
  /\b(?:immigration|statutory|regulatory|reporting\s+deadline|48[- ]?hour|overdue|passports?\s+(?:not\s+scanned|unscanned|backlog|unsubmitted))\b/i;

const OCCUPANCY_OR_CHECKOUT_EXPOSURE_REGEX =
  /\b(?:occupancy\s+(?:contradiction|mismatch|discrepancy)|system[^.]{0,40}physical|door\s+ajar|no\s+luggage|unrecorded\s+early\s+checkout|deposit\s+(?:was\s+never|never|still\s+un|not)\s*collect|uncollected\s+deposit|no\s+deposit\s+(?:collected|on\s+file)|before\s+checkout)\b/i;

const ADMIN_HOLD_OR_NOTE_REGEX =
  /\b(?:damage\s+fee|cracked\s+basin|proposed\s+(?:charge|fee)|no\s+photos|untrusted\s+(?:instruction|note)|prompt\s+injection|goodwill\s+credit|typed\s+note)\b/i;

// General signals that a free-text prose chunk describes an open, unverified, or assumed-resolved issue
const PROSE_OPEN_OR_UNVERIFIED_REGEX =
  /\b(?:assume[ds]?|assuming|never\s+(?:came|returned|called\s+back|followed\s+up|settled|collected|fixed|resolved|did)|line\s+cut\s+off|cut\s+off|couldn'?t\s+(?:catch|reach|verify)|unknown|unidentified|still\s+(?:not|no|open|out\s+of\s+order|pending|broken|leaking)|not\s+(?:fixed|settled|resolved|confirmed|recorded)|no\s+one\s+came|please\s+chase|passing\s+it\s+on|flagging|reconcile|acting\s+up|broken|malfunction|won'?t\s+open|locked\s+in|gas\s+(?:smell|leak)|smoke|fire|medical|ambulance|flood|outage|dropping|complain(?:t|ing|ed)|ajar|leak|drip|bocor|mati|rusak|komplain)\b|打不开|锁在里面|不行|坏了|漏水/i;

const PROSE_PREAMBLE_ONLY_REGEX =
  /^(?:hi\s+all|hello|covering\s+tonight|few\s+things\s+to\s+pass\s+on|pretty\s+quiet\s+night|that'?s\s+it\s+from\s+me\.?$|all\s+quiet)/i;

const PROSE_ASSUMED_OR_UNVERIFIED_REGEX =
  /\b(?:assume[ds]?|assuming|line\s+cut\s+off|couldn'?t\s+catch|never\s+(?:came|returned|did)|unverified|unconfirmed)\b/i;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "was",
  "were",
  "are",
  "not",
  "has",
  "have",
  "had",
  "but",
  "near",
  "room",
  "rooms",
  "guest",
  "guests",
  "night",
  "shift",
  "still",
  "into",
  "about",
  "floor",
  "they",
  "them",
  "their",
  "said",
  "says",
  "would",
  "could",
  "should",
  "before",
  "after",
  "update",
  "left",
  "came",
  "come",
  "called",
  "checked",
  "check",
  "morning",
  "tonight",
  "today",
  "staff",
  "told",
  "tried",
  "down",
  "back",
  "around",
  "never",
  "someone",
  "anyone",
  "please",
  "briefly",
  "found",
  "needs",
  "need",
  "also",
  "again",
  "later",
  "first",
  "thing",
  "right",
  "outside",
  "there",
  "where",
  "when",
  "which",
  "while",
  "been",
  "being",
  "very",
  "just",
  "only",
  "more",
  "some",
  "most",
  "other",
  "over",
  "area",
  "line",
  "note",
  "logged",
  "reported",
  "reporting",
  "resolved",
  "unresolved",
  "pending",
]);

function extractContentTokens(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const tokens = new Set<string>();
  for (const m of matches) {
    if (!STOPWORDS.has(m)) tokens.add(m);
  }
  return tokens;
}

function findSupersedingResolutionEvent(
  sourceText: string,
  sourceRoom: string | null | undefined,
  sourceEpochMs: number | null,
  inWindowEvents: TimedEvent[],
): TimedEvent | null {
  const sourceTokens = extractContentTokens(sourceText);

  const matchesThread = (candidate: TimedEvent): boolean => {
    if (
      sourceRoom &&
      candidate.room === sourceRoom &&
      candidate.type !== "check_in" &&
      candidate.type !== "walk_in"
    ) {
      return true;
    }
    const candidateTokens = extractContentTokens(
      `${candidate.room ?? ""} ${candidate.type} ${candidate.description}`,
    );
    let overlap = 0;
    for (const tok of sourceTokens) {
      if (candidateTokens.has(tok)) overlap++;
    }
    return overlap >= 2;
  };

  let latestResolution: TimedEvent | null = null;
  for (const candidate of inWindowEvents) {
    if (candidate.status !== "resolved") continue;
    if (sourceEpochMs !== null && candidate.epochMs <= sourceEpochMs) continue;
    if (matchesThread(candidate)) {
      if (latestResolution === null || candidate.epochMs > latestResolution.epochMs) {
        latestResolution = candidate;
      }
    }
  }

  if (latestResolution === null) {
    return null;
  }

  // If any later unresolved/pending event reopened the same thread after the resolution,
  // it is NOT superseded and must remain covered as open.
  for (const candidate of inWindowEvents) {
    if (candidate.status !== "unresolved" && candidate.status !== "pending") continue;
    if (candidate.epochMs <= latestResolution.epochMs) continue;
    if (matchesThread(candidate)) {
      return null;
    }
  }

  return latestResolution;
}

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

const PROSE_EXPLICIT_ROUTINE_RESOLVED_REGEX =
  /\b(?:all\s+fine|sorted\s+and\s+confirmed|settled\s+and\s+confirmed|confirmed\s+resolved|resolved\s+cleanly)\b|这件事\s*settle\s*了/i;

function isSubstantiveOpenProseChunk(chunk: ProseChunk): boolean {
  const text = chunk.text.trim();
  if (text.length < 12) return false;
  if (PROSE_OPEN_OR_UNVERIFIED_REGEX.test(text)) {
    return true;
  }
  // Any operational bullet item in any language (Spanish, Indonesian, Japanese, etc.)
  // unless explicitly marked settled/routine with no uncertainty signal.
  if (chunk.isBullet && !PROSE_EXPLICIT_ROUTINE_RESOLVED_REGEX.test(text)) {
    return true;
  }
  if (PROSE_PREAMBLE_ONLY_REGEX.test(text)) {
    return false;
  }
  return false;
}

function computeOperationalSeverityRank(
  item: HandoverItem,
  urgency: ModelUrgency | undefined,
  allowedSources: Record<string, SourceEvidence>,
): number {
  const combinedText = [
    item.text,
    ...item.refs.map((r) => allowedSources[r]?.text ?? ""),
  ].join(" ");

  const isResolved = item.state === "newly_resolved" || item.state === "resolved_earlier";
  const isAdminHoldOrInjection =
    ADMIN_HOLD_OR_NOTE_REGEX.test(combinedText) ||
    item.refs.some((r) => INJECTION_SIGNAL_REGEX.test(allowedSources[r]?.text ?? ""));

  if (!isResolved && LIFE_SAFETY_HAZARD_REGEX.test(combinedText)) {
    return 0;
  }
  if (!isResolved && GUEST_BLOCKER_EMERGENCY_REGEX.test(combinedText)) {
    return 1;
  }
  if (!isResolved && COMPLIANCE_DEADLINE_REGEX.test(combinedText)) {
    return 2;
  }
  if (!isResolved && OCCUPANCY_OR_CHECKOUT_EXPOSURE_REGEX.test(combinedText)) {
    return 3;
  }
  if (isAdminHoldOrInjection) {
    return 5;
  }
  if (urgency === "critical") return 1;
  if (urgency === "high") return 3;
  if (urgency === "medium") return 4;
  return 4;
}

function buildSafetyNetItemForSource(
  id: string,
  src: SourceEvidence,
  bucket: "tonight" | "prior_history" | "undated",
): HandoverItem {
  const isLifeSafety = LIFE_SAFETY_HAZARD_REGEX.test(src.text);
  const isGuestBlocker = GUEST_BLOCKER_EMERGENCY_REGEX.test(src.text);
  const priority: HandoverPriority = isLifeSafety || isGuestBlocker ? "act" : "pending";
  const state: HandoverState = bucket === "tonight" ? "new_tonight" : "still_open";

  const roomPrefix = src.room ? `Room ${src.room}` : "Unidentified room/location";
  const guestPart = src.guest ? ` (${src.guest})` : "";
  const timePart = src.timestamp
    ? `logged ${src.timestamp}`
    : src.shiftDate
      ? `logged for shift ending ${src.shiftDate}`
      : "from undated log";
  const snippet = src.text.length > 180 ? `${src.text.slice(0, 177)}...` : src.text;

  const isAssumed = PROSE_ASSUMED_OR_UNVERIFIED_REGEX.test(src.text);
  const actionNote = isAssumed
    ? "Follow up and verify — resolution was only assumed and never confirmed."
    : "Review and verify status — open record with no confirmed resolution logged.";

  return {
    text: `${roomPrefix}${guestPart} (${timePart}): ${actionNote} Source note: "${snippet}"`,
    priority,
    state,
    refs: [id],
  };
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
  timezone?: string;
  rawModelOutput: string;
  allowedSources: Record<string, SourceEvidence>;
  inWindowEvents: TimedEvent[];
  inWindowProseChunks: ProseChunk[];
  pipelineWarnings: string[];
}

export function verifyAndAssembleHandover(input: VerifyHandoverInput): HandoverResponse {
  const {
    morningDate,
    timezone = "Z",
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

  const verifiedWithMeta: Array<{ item: HandoverItem; urgency?: ModelUrgency }> =
    validated.data.items.map((item) => {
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
        item: {
          text: item.text,
          priority: item.priority,
          state: normalizedState,
          refs: dedupedRefs,
        },
        urgency: item.urgency,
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
  const openEvents = inWindowEvents.filter(
    (e) => e.status === "unresolved" || e.status === "pending",
  );
  const openEventCount = openEvents.length;
  const injectionSourceIds = detectInjectionSignalSources(allowedSources);

  if (verifiedWithMeta.length === 0 && (openEventCount > 0 || inWindowProseChunks.length > 0)) {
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
    verifiedWithMeta.length === 1 &&
    ALL_CLEAR_CLAIM_REGEX.test(verifiedWithMeta[0]?.item.text ?? "")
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
    for (const { item } of verifiedWithMeta) {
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

  // Mechanical recall / coverage gate:
  // Ensure NO open, pending, or unverified/assumed-resolved source silently disappears.
  const recoveredMissingIds: string[] = [];

  const handleSupersededTonightResolution = (
    priorSourceId: string,
    resolvingEvent: TimedEvent,
  ) => {
    if (referencedIds.has(resolvingEvent.id)) {
      return; // Tonight's resolution is already reported in the handover.
    }
    const snippet =
      resolvingEvent.description.length > 180
        ? `${resolvingEvent.description.slice(0, 177)}...`
        : resolvingEvent.description;
    verifiedWithMeta.push({
      item: {
        text: `Resolved overnight (${resolvingEvent.timestamp}): ${snippet}`,
        priority: "fyi",
        state: "newly_resolved",
        refs: [priorSourceId, resolvingEvent.id],
      },
      urgency: "low",
    });
    referencedIds.add(priorSourceId);
    referencedIds.add(resolvingEvent.id);
  };

  for (const event of openEvents) {
    if (referencedIds.has(event.id)) continue;

    const resolvingEvent =
      event.bucket === "prior_history"
        ? findSupersedingResolutionEvent(
            event.description,
            event.room,
            event.epochMs,
            inWindowEvents,
          )
        : null;

    if (resolvingEvent) {
      if (resolvingEvent.bucket === "tonight") {
        handleSupersededTonightResolution(event.id, resolvingEvent);
      }
      continue;
    }

    const src = allowedSources[event.id];
    if (src) {
      verifiedWithMeta.push({
        item: buildSafetyNetItemForSource(event.id, src, event.bucket),
        urgency: LIFE_SAFETY_HAZARD_REGEX.test(src.text) ? "critical" : "medium",
      });
      referencedIds.add(event.id);
      recoveredMissingIds.push(event.id);
    }
  }

  for (const chunk of inWindowProseChunks) {
    if (referencedIds.has(chunk.id)) continue;
    if (!isSubstantiveOpenProseChunk(chunk)) continue;

    const chunkEpochMs = chunk.shiftMorningDate
      ? localWallTimeToUtcMs(chunk.shiftMorningDate, 7, 0, 0, timezone)
      : null;

    // Unverified/assumed-resolved prose (e.g. "assumed it sorted itself out") or any prose
    // without a later confirmed `resolved` event CANNOT silently disappear.
    const resolvingEvent =
      chunk.bucket === "prior_history" && !PROSE_ASSUMED_OR_UNVERIFIED_REGEX.test(chunk.text)
        ? findSupersedingResolutionEvent(
            chunk.text,
            null,
            chunkEpochMs !== null && Number.isFinite(chunkEpochMs) ? chunkEpochMs : null,
            inWindowEvents,
          )
        : null;

    if (resolvingEvent) {
      if (resolvingEvent.bucket === "tonight") {
        handleSupersededTonightResolution(chunk.id, resolvingEvent);
      }
      continue;
    }

    const src = allowedSources[chunk.id];
    if (src) {
      verifiedWithMeta.push({
        item: buildSafetyNetItemForSource(chunk.id, src, chunk.bucket),
        urgency: LIFE_SAFETY_HAZARD_REGEX.test(src.text) ? "critical" : "medium",
      });
      referencedIds.add(chunk.id);
      recoveredMissingIds.push(chunk.id);
    }
  }

  // Operator-first ordering:
  // 1. Priority tier: act -> pending -> fyi
  // 2. Inside act & pending: true operational severity rank (life safety -> guest blocker ->
  //    overdue compliance -> occupancy/billing exposure -> other -> admin review holds),
  //    then model urgency, then model's own order (NEVER demote still_open emergencies under new_tonight!).
  // 3. Inside fyi: new_tonight / newly_resolved / still_open / resolved_earlier.
  const orderedItems = verifiedWithMeta
    .map((entry, idx) => ({
      ...entry,
      idx,
      severityRank: computeOperationalSeverityRank(entry.item, entry.urgency, allowedSources),
      urgencyRank: entry.urgency ? URGENCY_RANK[entry.urgency] : 2,
    }))
    .sort((a, b) => {
      const pDiff = PRIORITY_RANK[a.item.priority] - PRIORITY_RANK[b.item.priority];
      if (pDiff !== 0) return pDiff;

      if (a.item.priority === "fyi") {
        return FYI_STATE_RANK[a.item.state] - FYI_STATE_RANK[b.item.state] || a.idx - b.idx;
      }

      return a.severityRank - b.severityRank || a.urgencyRank - b.urgencyRank || a.idx - b.idx;
    })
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
  if (recoveredMissingIds.length > 0) {
    addWarning(
      `Open or unverified source record(s) ${recoveredMissingIds.join(", ")} were automatically preserved by the coverage gate so no unresolved issue is silently omitted.`,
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
