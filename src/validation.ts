import { z } from "zod";
import { ValidationError, type HandoverRequest } from "./types.js";

const YMD_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const OFFSET_TZ_REGEX = /^(?:Z|([+-])(\d{2}):(\d{2}))$/;
const ISO_TIMESTAMP_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function isValidYmd(value: string): boolean {
  const match = YMD_REGEX.exec(value);
  if (!match) return false;
  return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

export function parseOffsetMinutes(tz: string): number | null {
  const match = OFFSET_TZ_REGEX.exec(tz);
  if (!match) return null;
  if (tz === "Z") return 0;
  const sign = match[1] === "+" ? 1 : -1;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (minutes > 59) return null;
  const total = sign * (hours * 60 + minutes);
  if (total < -12 * 60 || total > 14 * 60) return null;
  return total;
}

export function isValidTimezone(tz: string): boolean {
  if (tz.length === 0) return false;
  if (parseOffsetMinutes(tz) !== null) {
    return true;
  }
  // Reject malformed offset-like strings such as "+99:00" or "+8:00"
  if (/^[+-]/.test(tz)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseIsoTimestampMs(value: string): number | null {
  const match = ISO_TIMESTAMP_REGEX.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const tzPart = match[8] ?? "Z";

  if (!isValidCalendarDate(year, month, day)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (parseOffsetMinutes(tzPart) === null) return null;

  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const hotelSchema = z
  .object({
    id: z.string().trim().min(1, "hotel.id must be a non-empty string"),
    name: z.string().trim().min(1, "hotel.name must be a non-empty string"),
    timezone: z
      .string()
      .trim()
      .refine(isValidTimezone, "hotel.timezone must be a valid UTC offset (±HH:MM / Z) or IANA timezone"),
    rooms: z.number().int().positive().optional(),
  })
  .strict();

const eventSchema = z.object({
  id: z.string().trim().min(1, "event.id must be a non-empty string"),
  timestamp: z
    .string()
    .refine((v) => parseIsoTimestampMs(v) !== null, "event.timestamp must be a valid ISO-8601 timestamp with timezone"),
  type: z.string().trim().min(1, "event.type must be a non-empty string"),
  room: z.string().nullable().optional(),
  guest: z.string().nullable().optional(),
  description: z.string(),
  status: z.string().optional(),
});

const handoverRequestSchema = z.object({
  hotel: hotelSchema,
  events: z.array(eventSchema),
  proseText: z.string(),
  morningDate: z
    .string()
    .refine(isValidYmd, "morningDate must be a valid YYYY-MM-DD calendar date"),
});

export function validateHandoverRequest(raw: unknown): HandoverRequest {
  const parsed = handoverRequestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join(".") || "$",
      message: issue.message,
    }));
    throw new ValidationError("Invalid handover request payload.", issues);
  }

  // Enforce unique event IDs so source references stay unambiguous.
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const event of parsed.data.events) {
    if (seen.has(event.id)) {
      duplicates.push(event.id);
    }
    seen.add(event.id);
  }
  if (duplicates.length > 0) {
    throw new ValidationError("Duplicate event IDs are not allowed.", {
      duplicates: Array.from(new Set(duplicates)),
    });
  }

  return parsed.data;
}
