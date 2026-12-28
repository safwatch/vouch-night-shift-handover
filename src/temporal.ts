import type { ShiftWindow, StructuredEvent, TimedEvent } from "./types.js";
import { parseIsoTimestampMs, parseOffsetMinutes } from "./validation.js";

const SHIFT_END_HOUR = 7;

export function addDaysYmd(ymd: string, deltaDays: number): string {
  const [yStr, mStr, dStr] = ymd.split("-");
  const date = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays));
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getIanaLocalParts(epochMs: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(epochMs));
  const read = (type: string): number => {
    const val = parts.find((p) => p.type === type)?.value;
    return Number(val ?? "0");
  };
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour") % 24,
    minute: read("minute"),
    second: read("second"),
  };
}

/**
 * Converts a wall-clock date+time in the hotel's timezone (either ±HH:MM/Z offset
 * or an IANA zone like "Asia/Singapore") into exact UTC epoch milliseconds.
 */
export function localWallTimeToUtcMs(
  ymd: string,
  hour: number,
  minute: number,
  second: number,
  timezone: string,
): number {
  const [yStr, mStr, dStr] = ymd.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);

  const fixedOffsetMin = parseOffsetMinutes(timezone);
  if (fixedOffsetMin !== null) {
    return wallAsUtcMs - fixedOffsetMin * 60_000;
  }

  // Two-pass convergence for IANA timezones (handles DST accurately).
  let guess = wallAsUtcMs;
  for (let i = 0; i < 3; i++) {
    const observed = getIanaLocalParts(guess, timezone);
    const observedAsUtcMs = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const diffMs = wallAsUtcMs - observedAsUtcMs;
    if (diffMs === 0) break;
    guess += diffMs;
  }
  return guess;
}

export function computeShiftWindow(morningDate: string, timezone: string): ShiftWindow {
  const prevMorningDate = addDaysYmd(morningDate, -1);
  const cutoffMs = localWallTimeToUtcMs(morningDate, SHIFT_END_HOUR, 0, 0, timezone);
  const prevCutoffMs = localWallTimeToUtcMs(prevMorningDate, SHIFT_END_HOUR, 0, 0, timezone);
  const cutoffLocalLabel = `${morningDate} 07:00 (${timezone})`;

  return {
    morningDate,
    prevMorningDate,
    timezone,
    cutoffMs,
    prevCutoffMs,
    cutoffLocalLabel,
  };
}

export interface PartitionedEvents {
  priorEvents: TimedEvent[];
  tonightEvents: TimedEvent[];
  inWindowEvents: TimedEvent[];
  excludedFutureEvents: StructuredEvent[];
}

export function partitionEvents(
  events: StructuredEvent[],
  window: ShiftWindow,
): PartitionedEvents {
  const decorated = events.map((event, index) => {
    const epochMs = parseIsoTimestampMs(event.timestamp);
    if (epochMs === null) {
      throw new Error(`Unexpected unparsed timestamp for event ${event.id}`);
    }
    return { event, epochMs, index };
  });

  // Sort strictly chronologically regardless of input array ordering.
  decorated.sort((a, b) => a.epochMs - b.epochMs || a.index - b.index);

  const priorEvents: TimedEvent[] = [];
  const tonightEvents: TimedEvent[] = [];
  const excludedFutureEvents: StructuredEvent[] = [];

  for (const { event, epochMs } of decorated) {
    if (epochMs > window.cutoffMs) {
      excludedFutureEvents.push(event);
      continue;
    }
    if (epochMs > window.prevCutoffMs) {
      tonightEvents.push({ ...event, epochMs, bucket: "tonight" });
    } else {
      priorEvents.push({ ...event, epochMs, bucket: "prior_history" });
    }
  }

  return {
    priorEvents,
    tonightEvents,
    inWindowEvents: [...priorEvents, ...tonightEvents],
    excludedFutureEvents,
  };
}
