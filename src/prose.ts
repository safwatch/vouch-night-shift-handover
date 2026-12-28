import type { ProseChunk } from "./types.js";
import { addDaysYmd } from "./temporal.js";
import { isValidCalendarDate, isValidYmd } from "./validation.js";

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function formatYmd(year: number, month: number, day: number): string | null {
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function inferClosestYear(month: number, day: number, referenceMorningDate: string): number {
  const refYear = Number(referenceMorningDate.slice(0, 4));
  const refMs = Date.parse(`${referenceMorningDate}T00:00:00Z`);
  let bestYear = refYear;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidateYear of [refYear - 1, refYear, refYear + 1]) {
    if (!isValidCalendarDate(candidateYear, month, day)) continue;
    const candidateMs = Date.UTC(candidateYear, month - 1, day);
    const dist = Math.abs(candidateMs - refMs);
    if (dist < bestDistance) {
      bestDistance = dist;
      bestYear = candidateYear;
    }
  }
  return bestYear;
}

function extractAllDatesFromLine(line: string, referenceMorningDate: string): string[] {
  const found: Array<{ index: number; ymd: string }> = [];

  // 1. ISO dates: YYYY-MM-DD
  const isoRegex = /\b(\d{4}-\d{2}-\d{2})\b/g;
  for (const match of line.matchAll(isoRegex)) {
    const val = match[1];
    if (val && isValidYmd(val)) {
      found.push({ index: match.index ?? 0, ymd: val });
    }
  }

  // 2. Day-Month-(Year): e.g. "27 May", "28 May 2026"
  const dmyRegex =
    /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:[,\s]+(\d{4}))?\b/gi;
  for (const match of line.matchAll(dmyRegex)) {
    const day = Number(match[1]);
    const monthKey = (match[2] ?? "").toLowerCase();
    const month = MONTHS[monthKey];
    if (!month) continue;
    const year = match[3] ? Number(match[3]) : inferClosestYear(month, day, referenceMorningDate);
    const ymd = formatYmd(year, month, day);
    if (ymd) found.push({ index: match.index ?? 0, ymd });
  }

  // 3. Month-Day-(Year): e.g. "May 28", "May 28, 2026"
  const mdyRegex =
    /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:[,\s]+(\d{4}))?\b/gi;
  for (const match of line.matchAll(mdyRegex)) {
    const monthKey = (match[1] ?? "").toLowerCase();
    const month = MONTHS[monthKey];
    const day = Number(match[2]);
    if (!month) continue;
    const year = match[3] ? Number(match[3]) : inferClosestYear(month, day, referenceMorningDate);
    const ymd = formatYmd(year, month, day);
    if (ymd) found.push({ index: match.index ?? 0, ymd });
  }

  // 4. CJK date: e.g. "2026年5月28日" or "5月28日"
  const cjkRegex = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g;
  for (const match of line.matchAll(cjkRegex)) {
    const month = Number(match[2]);
    const day = Number(match[3]);
    const year = match[1] ? Number(match[1]) : inferClosestYear(month, day, referenceMorningDate);
    const ymd = formatYmd(year, month, day);
    if (ymd) found.push({ index: match.index ?? 0, ymd });
  }

  found.sort((a, b) => a.index - b.index);
  // Deduplicate identical consecutive dates captured by overlapping patterns
  const unique: string[] = [];
  for (const item of found) {
    if (unique[unique.length - 1] !== item.ymd) {
      unique.push(item.ymd);
    }
  }
  return unique;
}

/**
 * Extracts the shift's morning date from a section heading line.
 * - Range headings ("Night of Wed 27 May -> morning Thu 28 May") resolve to the ending morning date (2026-05-28).
 * - Single-date "Night of <date>" headings (without "morning") resolve to <date> + 1 day.
 * - Single-date morning/general headings resolve to that date directly.
 */
export function extractSectionMorningDate(
  headingText: string,
  referenceMorningDate: string,
): string | null {
  const dates = extractAllDatesFromLine(headingText, referenceMorningDate);
  if (dates.length === 0) return null;
  if (dates.length >= 2) {
    return dates[dates.length - 1] ?? null;
  }

  const singleDate = dates[0]!;
  const lower = headingText.toLowerCase();
  const explicitlyNightOnly =
    /\bnight\s+of\b/.test(lower) && !/\bmorning\b/.test(lower) && !/→|->|\bto\b/.test(lower);
  return explicitlyNightOnly ? addDaysYmd(singleDate, 1) : singleDate;
}

interface RawSection {
  heading: string | null;
  headingLevel: number;
  shiftMorningDate: string | null;
  lines: string[];
}

export interface ParsedProseResult {
  inWindowChunks: ProseChunk[];
  excludedFutureChunks: ProseChunk[];
  hasUndatedProse: boolean;
}

function splitSectionLinesIntoVerbatimChunks(
  lines: string[],
): Array<{ text: string; isBullet: boolean }> {
  const chunks: Array<{ text: string; isBullet: boolean }> = [];
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.join("\n").trim();
    if (text.length > 0) {
      chunks.push({ text, isBullet: false });
    }
    paragraphLines = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || /^[-*_]{3,}$/.test(trimmed)) {
      flushParagraph();
      continue;
    }

    // Match markdown list items (-, *, •, or numbered 1.)
    const bulletMatch = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(trimmed);
    if (bulletMatch && bulletMatch[1]) {
      flushParagraph();
      chunks.push({ text: bulletMatch[1].trim(), isBullet: true });
      continue;
    }

    paragraphLines.push(trimmed);
  }
  flushParagraph();

  return chunks;
}

export function parseAndFilterProse(
  proseText: string,
  morningDate: string,
  reservedIds: ReadonlySet<string> = new Set(),
): ParsedProseResult {
  const normalized = proseText.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return {
      inWindowChunks: [],
      excludedFutureChunks: [],
      hasUndatedProse: false,
    };
  }

  const rawLines = normalized.split("\n");
  const sections: RawSection[] = [];
  let current: RawSection = {
    heading: null,
    headingLevel: 0,
    shiftMorningDate: null,
    lines: [],
  };

  for (const line of rawLines) {
    const mdHeading = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (mdHeading && mdHeading[1] && mdHeading[2]) {
      if (current.heading !== null || current.lines.some((l) => l.trim().length > 0)) {
        sections.push(current);
      }
      const headingText = mdHeading[2].trim();
      current = {
        heading: headingText,
        headingLevel: mdHeading[1].length,
        shiftMorningDate: extractSectionMorningDate(headingText, morningDate),
        lines: [],
      };
      continue;
    }

    // Recognize non-markdown standalone shift date headers (e.g. "Night of 27 May -> 28 May" or "2026-05-28:")
    const trimmed = line.trim();
    const looksLikeStandaloneDateHeader =
      trimmed.length <= 100 &&
      !/^[-*•>]/.test(trimmed) &&
      !/[.!?]$/.test(trimmed) &&
      /^(?:night\s+of|shift\b|morning\s+of|log\s+for|date:|mon|tue|wed|thu|fri|sat|sun|\d{4}-\d{2}-\d{2}\b)/i.test(
        trimmed,
      ) &&
      extractSectionMorningDate(trimmed, morningDate) !== null;

    if (looksLikeStandaloneDateHeader) {
      if (current.heading !== null || current.lines.some((l) => l.trim().length > 0)) {
        sections.push(current);
      }
      current = {
        heading: trimmed,
        headingLevel: 2,
        shiftMorningDate: extractSectionMorningDate(trimmed, morningDate),
        lines: [],
      };
      continue;
    }

    current.lines.push(line);
  }
  if (current.heading !== null || current.lines.some((l) => l.trim().length > 0)) {
    sections.push(current);
  }

  const hasAnyDatedSection = sections.some((s) => s.shiftMorningDate !== null);

  const inWindowChunks: ProseChunk[] = [];
  const excludedFutureChunks: ProseChunk[] = [];
  let hasUndatedProse = false;
  let seq = 1;
  const nextProseId = (): string => {
    while (true) {
      const candidate = `prose_${String(seq++).padStart(3, "0")}`;
      if (!reservedIds.has(candidate)) return candidate;
    }
  };

  for (const section of sections) {
    // Skip pure document-level title/blockquote preamble when explicit dated shift sections exist.
    if (
      hasAnyDatedSection &&
      section.shiftMorningDate === null &&
      section.headingLevel <= 1
    ) {
      const nonMetaLines = section.lines.filter((l) => {
        const t = l.trim();
        return t.length > 0 && !t.startsWith(">") && !/^[-*_]{3,}$/.test(t);
      });
      if (nonMetaLines.length === 0) {
        continue;
      }
    }

    const verbatimPieces = splitSectionLinesIntoVerbatimChunks(section.lines);
    if (verbatimPieces.length === 0) continue;

    if (section.shiftMorningDate === null) {
      hasUndatedProse = true;
      for (const piece of verbatimPieces) {
        inWindowChunks.push({
          id: nextProseId(),
          text: piece.text,
          shiftMorningDate: null,
          shiftLabel: section.heading,
          bucket: "undated",
          isBullet: piece.isBullet,
        });
      }
      continue;
    }

    const isFuture = section.shiftMorningDate > morningDate;
    const bucket: ProseChunk["bucket"] =
      section.shiftMorningDate === morningDate ? "tonight" : "prior_history";

    for (const piece of verbatimPieces) {
      const chunk: ProseChunk = {
        id: nextProseId(),
        text: piece.text,
        shiftMorningDate: section.shiftMorningDate,
        shiftLabel: section.heading,
        bucket,
        isBullet: piece.isBullet,
      };
      if (isFuture) {
        excludedFutureChunks.push(chunk);
      } else {
        inWindowChunks.push(chunk);
      }
    }
  }

  return {
    inWindowChunks,
    excludedFutureChunks,
    hasUndatedProse,
  };
}
