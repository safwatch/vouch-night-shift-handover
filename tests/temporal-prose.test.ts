import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractSectionMorningDate, parseAndFilterProse } from "../src/prose.js";
import { SAMPLE_DATASET } from "../src/sample-data.js";
import { computeShiftWindow, partitionEvents } from "../src/temporal.js";

const root = resolve(import.meta.dirname, "..");
const rawEventsFile = JSON.parse(readFileSync(resolve(root, "data/events.json"), "utf8"));
const rawProseFile = readFileSync(resolve(root, "data/night-logs.md"), "utf8");

describe("Sample dataset parity", () => {
  it("matches data/events.json and data/night-logs.md byte-for-byte", () => {
    expect(SAMPLE_DATASET.hotel).toEqual(rawEventsFile.hotel);
    expect(SAMPLE_DATASET.events).toEqual(rawEventsFile.events);
    expect(SAMPLE_DATASET.proseText).toBe(rawProseFile);
  });
});

describe("Temporal 07:00 shift cutoff and event partitioning", () => {
  it("excludes out-of-order evt_0014 and includes out-of-order evt_0024 on 2026-05-29 (+08:00)", () => {
    const window = computeShiftWindow("2026-05-29", "+08:00");
    const result = partitionEvents(SAMPLE_DATASET.events, window);

    const inWindowIds = result.inWindowEvents.map((e) => e.id);
    const excludedIds = result.excludedFutureEvents.map((e) => e.id);
    const tonightIds = result.tonightEvents.map((e) => e.id);
    const priorIds = result.priorEvents.map((e) => e.id);

    expect(excludedIds).toContain("evt_0014");
    expect(inWindowIds).not.toContain("evt_0014");
    expect(priorIds).toContain("evt_0024");
    expect(tonightIds).toEqual(["evt_0012", "evt_0013", "evt_0015", "evt_0016", "evt_0017"]);

    // Verify strict ascending chronological sort across inWindowEvents
    for (let i = 1; i < result.inWindowEvents.length; i++) {
      expect(result.inWindowEvents[i]!.epochMs).toBeGreaterThanOrEqual(
        result.inWindowEvents[i - 1]!.epochMs,
      );
    }
  });

  it("includes evt_0014 in tonight and moves evt_0013 to prior_history on 2026-05-30 (+08:00)", () => {
    const window = computeShiftWindow("2026-05-30", "+08:00");
    const result = partitionEvents(SAMPLE_DATASET.events, window);

    expect(result.excludedFutureEvents).toHaveLength(0);
    expect(result.inWindowEvents).toHaveLength(26);
    expect(result.tonightEvents.map((e) => e.id)).toContain("evt_0014");
    expect(result.tonightEvents.map((e) => e.id)).toContain("evt_0026");
    expect(result.priorEvents.map((e) => e.id)).toContain("evt_0013");
  });

  it("enforces exact 07:00 boundary across fixed offsets and IANA timezones", () => {
    const window = computeShiftWindow("2026-05-29", "America/New_York"); // EDT = -04:00
    const result = partitionEvents(
      [
        {
          id: "at_cutoff",
          timestamp: "2026-05-29T07:00:00-04:00",
          type: "note",
          description: "Exact cutoff event",
        },
        {
          id: "one_sec_after",
          timestamp: "2026-05-29T07:00:01-04:00",
          type: "note",
          description: "Post-cutoff event",
        },
      ],
      window,
    );

    expect(result.tonightEvents.map((e) => e.id)).toEqual(["at_cutoff"]);
    expect(result.excludedFutureEvents.map((e) => e.id)).toEqual(["one_sec_after"]);
  });
});

describe("Multilingual prose log parsing and date filtering", () => {
  it("extracts shift morning date from range headings, single-date headings, and CJK headings", () => {
    expect(
      extractSectionMorningDate(
        "Night of Wed 27 May → morning Thu 28 May (relief cover — system was down)",
        "2026-05-30",
      ),
    ).toBe("2026-05-28");
    expect(extractSectionMorningDate("Night of 2026-05-29", "2026-05-30")).toBe("2026-05-30");
    expect(extractSectionMorningDate("Morning 2026-05-29", "2026-05-30")).toBe("2026-05-29");
    expect(extractSectionMorningDate("2026年5月28日 夜班交接", "2026-05-30")).toBe("2026-05-28");
  });

  it("splits data/night-logs.md into verbatim chunks including both Mandarin entries", () => {
    const parsed = parseAndFilterProse(SAMPLE_DATASET.proseText, "2026-05-29");
    expect(parsed.hasUndatedProse).toBe(false);
    expect(parsed.excludedFutureChunks).toHaveLength(0);
    expect(parsed.inWindowChunks.length).toBeGreaterThanOrEqual(8);

    const normalizedRaw = SAMPLE_DATASET.proseText.replace(/\r\n/g, "\n");
    for (const chunk of parsed.inWindowChunks) {
      expect(normalizedRaw.includes(chunk.text)).toBe(true);
      expect(chunk.shiftMorningDate).toBe("2026-05-28");
      expect(chunk.bucket).toBe("prior_history");
    }

    expect(parsed.inWindowChunks.some((c) => c.text.includes("312 那个 no-show"))).toBe(true);
    expect(parsed.inWindowChunks.some((c) => c.text.includes("208 房的客人"))).toBe(true);
  });

  it("excludes future prose sections when morningDate precedes the prose shift", () => {
    const multiNight = [
      "## Night of Wed 27 May -> morning Thu 28 May",
      "- Room 101 TV remote battery replaced.",
      "",
      "## Night of Sat 30 May -> morning Sun 31 May",
      "- Room 404 elevator outage on Sunday night.",
    ].join("\n");

    const parsed = parseAndFilterProse(multiNight, "2026-05-30");
    expect(parsed.inWindowChunks.map((c) => c.text)).toEqual([
      "Room 101 TV remote battery replaced.",
    ]);
    expect(parsed.excludedFutureChunks.map((c) => c.text)).toEqual([
      "Room 404 elevator outage on Sunday night.",
    ]);
  });

  it("flags undated prose and avoids colliding with existing event IDs", () => {
    const parsed = parseAndFilterProse(
      "- Guest in 105 requested extra pillows.",
      "2026-05-30",
      new Set(["prose_001"]),
    );
    expect(parsed.hasUndatedProse).toBe(true);
    expect(parsed.inWindowChunks).toHaveLength(1);
    expect(parsed.inWindowChunks[0]!.id).toBe("prose_002");
    expect(parsed.inWindowChunks[0]!.bucket).toBe("undated");
  });
});
