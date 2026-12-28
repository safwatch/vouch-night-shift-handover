export interface HotelInfo {
  id: string;
  name: string;
  timezone: string;
  rooms?: number;
}

export interface StructuredEvent {
  id: string;
  timestamp: string;
  type: string;
  room?: string | null;
  guest?: string | null;
  description: string;
  status?: string;
}

export interface HandoverRequest {
  hotel: HotelInfo;
  events: StructuredEvent[];
  proseText: string;
  morningDate: string;
}

export type HandoverPriority = "act" | "pending" | "fyi";

export type HandoverState =
  | "still_open"
  | "newly_resolved"
  | "new_tonight"
  | "resolved_earlier";

export interface HandoverItem {
  text: string;
  priority: HandoverPriority;
  state: HandoverState;
  refs: string[];
}

export interface SourceEvidence {
  text: string;
  kind: "event" | "prose";
  timestamp?: string;
  shiftDate?: string | null;
  shiftLabel?: string;
  room?: string | null;
  guest?: string | null;
  type?: string;
  status?: string;
}

export interface HandoverResponse {
  morningDate: string;
  items: HandoverItem[];
  sources: Record<string, SourceEvidence>;
  warnings: string[];
}

export interface TimedEvent extends StructuredEvent {
  epochMs: number;
  bucket: "prior_history" | "tonight";
}

export interface ProseChunk {
  id: string;
  text: string;
  shiftMorningDate: string | null;
  shiftLabel: string | null;
  bucket: "prior_history" | "tonight" | "undated";
  isBullet?: boolean;
}

export interface ShiftWindow {
  morningDate: string;
  prevMorningDate: string;
  timezone: string;
  cutoffMs: number;
  prevCutoffMs: number;
  cutoffLocalLabel: string;
}

export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class ValidationError extends HttpError {
  constructor(message: string, details?: unknown) {
    super(400, "VALIDATION_ERROR", message, details);
    this.name = "ValidationError";
  }
}

export class GenerationError extends HttpError {
  constructor(message: string, details?: unknown, statusCode = 502) {
    super(statusCode, "GENERATION_FAILED", message, details);
    this.name = "GenerationError";
  }
}
