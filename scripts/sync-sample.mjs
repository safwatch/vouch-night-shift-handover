import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const eventsJson = JSON.parse(readFileSync(resolve(root, "data/events.json"), "utf8"));
const proseText = readFileSync(resolve(root, "data/night-logs.md"), "utf8");

const output = `// Auto-generated from data/events.json and data/night-logs.md via scripts/sync-sample.mjs
// Do not hand-edit; keeps Node.js, Vitest, and Cloudflare Workers sample payloads identical.
import type { HotelInfo, StructuredEvent } from "./types.js";

export interface SampleDataset {
  hotel: HotelInfo;
  events: StructuredEvent[];
  proseText: string;
  suggestedMorningDates: string[];
}

export const SAMPLE_DATASET: SampleDataset = ${JSON.stringify(
  {
    hotel: eventsJson.hotel,
    events: eventsJson.events,
    proseText,
    suggestedMorningDates: [
      "2026-05-30",
      "2026-05-29",
      "2026-05-28",
      "2026-05-27",
      "2026-05-26",
    ],
  },
  null,
  2,
)};
`;

writeFileSync(resolve(root, "src/sample-data.ts"), output, "utf8");
console.log("Synced src/sample-data.ts from data/events.json and data/night-logs.md");
