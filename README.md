# Vouch Night-Shift Handover Service

Evidence-grounded, action-first 07:00 morning front-desk handover service and browser evidence inspector, built for the [Full Stack Engineer Technical Assessment](BRIEF.md).

## Live Deployment

- **Browser UI:** https://vouch-night-shift-handover.safwatchalit.workers.dev/
- **API Endpoint:** `POST https://vouch-night-shift-handover.safwatchalit.workers.dev/handover`
- **Health Check:** `GET https://vouch-night-shift-handover.safwatchalit.workers.dev/health`

## What It Does

- **Ingests both formats:** Reconciles structured JSON front-desk events (`data/events.json`) and free-text multilingual relief-staff night logs (`data/night-logs.md`) into a single morning handover.
- **Deterministic `07:00` shift cutoff:** Enforces exact hotel-timezone cutoffs (`±HH:MM`, `Z`, or IANA timezones), sorts out-of-order events chronologically, excludes post-cutoff records before LLM prompting, and flags undated prose.
- **Mechanical grounding & prompt-injection defense:** Wraps all logged records as untrusted data inside nonced XML delimiters, validates every model reference against an immutable server-side verbatim source store, binds `sources[id].text` verbatim from original input, and fails loud (`5xx`) on ungrounded or hijacked outputs.
- **Browser evidence inspector:** Plain HTML/CSS/JS UI served from the same backend with morning date selection, action-first grouping (`ACT` / `PENDING` / `FYI`), clickable verbatim evidence inspection, explicit loading/error/retry states, and strict `textContent`-only XSS safety.
- **Structured JSON logging:** Emits single-line JSON logs with `requestId`, `hotelId`, `morningDate`, `timezone`, in-window/excluded counts, model/fallback info, latency, outcome, and error reason.

## Quick Start (Local Node.js)

```bash
pnpm install
cp .env.example .env
# Set OPENAI_API_KEY in .env (defaults to https://api.openai.com/v1 + gpt-4o-mini;
# set OPENAI_BASE_URL / OPENAI_MODEL / OPENAI_FALLBACK_MODEL for any OpenAI-compatible gateway)
pnpm dev
```

Open `http://localhost:3000` in your browser, or run the compiled build:

```bash
pnpm run build
pnpm start
```

## Run Tests & Typecheck (Offline, Zero Tokens)

```bash
pnpm run typecheck
pnpm test
```

Vitest mocks the `LlmClient` seam so all unit and integration tests run deterministically offline.

## Cloudflare Workers Runtime

The same Hono application (`src/app.ts`) runs on Cloudflare Workers + Static Assets via `src/worker.ts` and `wrangler.jsonc`:

```bash
pnpm run dev:worker
```

## Sample `curl` Requests (Live Deployment)

Empty-feed warning check (no LLM call required):

```bash
curl -sS -X POST https://vouch-night-shift-handover.safwatchalit.workers.dev/handover \
  -H "Content-Type: application/json" \
  -d '{
    "hotel": { "id": "lumen-sg", "name": "Lumen Boutique Hotel", "timezone": "+08:00" },
    "events": [],
    "proseText": "",
    "morningDate": "2026-05-30"
  }'
```

Full sample handover using `data/events.json` and `data/night-logs.md` (change `morningDate` to `2026-05-29` or `2026-05-30`):

```bash
node -e '
const fs = require("fs");
const d = JSON.parse(fs.readFileSync("data/events.json", "utf8"));
const proseText = fs.readFileSync("data/night-logs.md", "utf8");
console.log(JSON.stringify({ hotel: d.hotel, events: d.events, proseText, morningDate: "2026-05-30" }));
' | curl -sS -X POST https://vouch-night-shift-handover.safwatchalit.workers.dev/handover \
  -H "Content-Type: application/json" \
  --data-binary @-
```

## Key Docs

- [BRIEF.md](BRIEF.md) — Assessment specification and requirements.
- [AGENTS.md](AGENTS.md) — Architecture, module seams, and hard invariants for engineers and AI agents.
- [DECISIONS.md](DECISIONS.md) — Tradeoffs, reconciliation & grounding design, verified AI fix, and hours 3–6 roadmap.
