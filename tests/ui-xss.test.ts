import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { LlmClient } from "../src/llm.js";
import { createJsonLogger } from "../src/logger.js";

const root = resolve(import.meta.dirname, "..");

describe("Browser UI XSS safety guarantees", () => {
  it("contains zero dangerous HTML injection sinks in public/app.js", () => {
    const js = readFileSync(resolve(root, "public/app.js"), "utf8");
    expect(js).not.toMatch(/\.innerHTML\b/);
    expect(js).not.toMatch(/\.outerHTML\b/);
    expect(js).not.toMatch(/insertAdjacentHTML\b/);
    expect(js).not.toMatch(/document\.write\b/);
    expect(js).not.toMatch(/\beval\s*\(/);
    expect(js).not.toMatch(/new\s+Function\s*\(/);
    expect(js).toContain("textContent");
  });

  it("contains zero inline JS event handlers in public/index.html", () => {
    const html = readFileSync(resolve(root, "public/index.html"), "utf8");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it("clears stale handover items, warnings, counts, and evidence on load and error in public/app.js", () => {
    const js = readFileSync(resolve(root, "public/app.js"), "utf8");
    expect(js).toContain("function clearDisplayedHandover(");
    const clearCalls = js.match(/clearDisplayedHandover\(/g) ?? [];
    // Called in: function def + malformed hotel + malformed events + loading start + !response.ok + catch + init catch (>= 7)
    expect(clearCalls.length).toBeGreaterThanOrEqual(7);
  });

  it("preserves raw HTML/script payloads verbatim in API sources without executing or stripping them", async () => {
    const xssPayload = '<img src=x onerror=alert(1)><script>alert("xss")</script> Room 101';
    const llm: LlmClient = {
      async completeJson() {
        return {
          content: JSON.stringify({
            items: [
              {
                text: "Room 101 guest submitted note containing raw HTML markup; inspect source.",
                priority: "pending",
                state: "new_tonight",
                refs: ["evt_xss"],
              },
            ],
            warnings: [],
          }),
          model: "mock-model",
          fallbackUsed: false,
        };
      },
    };

    const app = createApp({ llmClient: llm, logger: createJsonLogger(() => {}) });
    const res = await app.request("/handover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hotel: { id: "h-xss", name: "Test Hotel", timezone: "+08:00" },
        events: [
          {
            id: "evt_xss",
            timestamp: "2026-05-30T01:00:00+08:00",
            type: "guest_message",
            room: "101",
            guest: "<b>Mallory</b>",
            description: xssPayload,
            status: "pending",
          },
        ],
        proseText: "",
        morningDate: "2026-05-30",
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sources.evt_xss.text).toBe(xssPayload);
    expect(body.sources.evt_xss.guest).toBe("<b>Mallory</b>");
  });
});
