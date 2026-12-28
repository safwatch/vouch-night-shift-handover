# Engineering Decisions — Vouch Night-Shift Handover

- **Session Start:** 2026-12-28 21:16 WIB (UTC+7)
- **Session Stop:** 2026-12-28 21:47 WIB (UTC+7) (~31 minutes focused build + live verification)
- **Live URL:** `https://vouch-night-shift-handover.safwatchalit.workers.dev`
- **Runtime & Deployment:** TypeScript + Hono + Zod (`src/app.ts`) running identically on Node.js (`src/server.ts`) and Cloudflare Workers + Static Assets (`src/worker.ts`).

---

## 1. What Was Built vs. Deliberately Skipped

### Built
- **Strict API (`POST /handover`, `GET /health`, `GET /api/sample`):**
  - Zod request schema (`src/validation.ts`) enforcing valid JSON, real calendar `morningDate` (rejects impossible dates like `2026-02-30`), valid ISO-8601 timestamps with explicit offsets, valid UTC offset (`±HH:MM`/`Z`) or IANA timezones, strict field types, and unique event IDs (`400` on any violation).
  - Deterministic `07:00` shift-cutoff engine (`src/temporal.ts`) and general-purpose multilingual prose parser (`src/prose.ts`) supporting English, ISO, and CJK date headers, excluding post-cutoff events/prose before the model ever sees them.
  - Prompt-injection-hardened OpenAI-compatible LLM reconciler (`src/prompt.ts`, `src/llm.ts`) configurable via environment variables (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, optional `OPENAI_FALLBACK_MODEL`, enforced `max_tokens >= 4096`), defaulting to standard OpenAI when unset.
  - Mechanical post-verification & grounding gate (`src/verifier.ts`) that rejects fabricated or post-cutoff `refs`, binds `sources[id].text` strictly from the server-side verbatim store, normalizes impossible temporal states, blocks prompt-injection suppression/approval hijacks, and applies deterministic priority/state ordering.
  - Single-line structured JSON logging (`src/logger.ts`) recording `requestId`, `hotelId`, `morningDate`, `timezone`, in-window/excluded counts, model, latency, outcome, and failure `reason`.
  - Plain HTML/CSS/JS browser view (`public/`) served from the same backend with morning date selection (`2026-05-29`, `2026-05-30`, custom date, editable payload drawer), action-first grouping, clickable verbatim source evidence inspector, explicit loading/error/retry states, and strict `textContent`-only XSS-safe rendering.
  - Offline deterministic Vitest suite (`tests/`, 25 tests with mocked LLM) covering validation, cutoff boundaries, multilingual prose chunking, grounding/anti-injection verification, Workers `fetch` compatibility, error/fallback semantics, and XSS safety.

### Deliberately Skipped (and Why)
- **Authentication / Login Wall (e.g., Clerk / OAuth / API keys):** `BRIEF.md` requires evaluators to call `POST /handover` directly with `curl` and open the browser view immediately. Multi-tenant auth belongs in Hours 3–6.
- **Database / Persistent State:** The contract passes the event history and prose log in each `POST /handover` payload, so keeping the service stateless eliminates infra overhead and makes every request reproducible and easy to debug.
- **Heavy Frontend Framework / Component Library:** `BRIEF.md` notes *"Plain HTML and JavaScript are enough"* and *"Utility over beauty."* Plain HTML/CSS/JS served directly from the same backend avoids bundler complexity, guarantees zero-overhead XSS safety via `textContent`, and keeps the Worker bundle tiny (~53 KiB gzipped).
- **Deterministic Non-LLM Fallback Synthesizer:** Because free-text logs are open-ended and multilingual (e.g., Mandarin Chinese, Bahasa Indonesia), a brittle regex-only fallback would silently miss critical issues or misclassify nuance. Failing loud (`502`/`503`/`504`) with an optional fallback LLM model is safer for an unattended 7am workflow than returning a deceptively partial `200` handover.

---

## 2. Cross-Night Reconciliation Strategy

1. **Exact `07:00` Hotel-Timezone Shift Windows (`src/temporal.ts`):**
   - For any `morningDate` and `hotel.timezone` (fixed offset like `+08:00` or IANA zone like `America/New_York`), the service computes:
     - `cutoffMs` = `morningDate` at `07:00:00` local time
     - `prevCutoffMs` = `(morningDate - 1 day)` at `07:00:00` local time
   - All structured events are sorted strictly by parsed UTC epoch ascending (so out-of-order array positions like `evt_0014` and `evt_0024` never corrupt chronology) and partitioned into:
     - `excluded_future` (`> cutoffMs`) — dropped before prompting.
     - `tonight` (`(prevCutoffMs, cutoffMs]`) — everything since yesterday's 07:00 handover.
     - `prior_history` (`<= prevCutoffMs`) — unresolved history and earlier context.
2. **Free-Text Prose Sectioning (`src/prose.ts`):**
   - Splits prose by markdown or standalone shift date headings (supporting range headings like `Night of Wed 27 May → morning Thu 28 May`, ISO dates, `Night of <date>`, and CJK dates) into atomic verbatim chunks (`prose_001`, `prose_002`, ...).
   - Sections whose morning date exceeds `morningDate` are excluded; undated prose is kept in-window with an explicit data-quality warning rather than being silently dropped or guessed as "tonight."
3. **Thread Synthesis + Mechanical State Enforcement (`src/prompt.ts`, `src/verifier.ts`):**
   - The LLM receives clearly labeled `[bucket=prior_history]` / `[bucket=tonight]` records and consolidates multi-night threads (e.g., Room 112 aircon across `evt_0002` -> `prose_004` -> `evt_0018`; 2nd-floor corridor leak across `evt_0008` -> `prose_005` -> `evt_0013`; Room 312 no-show charge -> dispute across `evt_0010` -> `prose_006` -> `evt_0012`) into single items citing all source IDs.
   - `verifier.ts` enforces deterministic state invariants: if every cited `ref` is from `tonight`, the item cannot be `still_open`/`newly_resolved`/`resolved_earlier` and is clamped to `new_tonight`; if every cited `ref` is from `prior_history`, `newly_resolved` is clamped to `resolved_earlier` and `new_tonight` cannot leak from old history.

---

## 3. Grounding, Incomplete/Contradictory Input & Anti-Hallucination Controls

Because this workflow runs unattended across hundreds of hotels, the LLM is **never trusted as a source of truth**:

1. **Immutable Pre-Cutoff Verbatim Store:** Before calling the LLM, the server constructs `allowedSources` containing only `<= 07:00` events and prose chunks with their exact verbatim strings. The LLM only returns item summaries and `refs` IDs — it never generates or edits `sources[id].text`.
2. **Strict Reference Gate (Fail Loud):** `verifyAndAssembleHandover` parses and validates the model JSON via Zod, then checks every `ref` in `item.refs` against `allowedSources`. Any empty `refs`, fabricated ID, or excluded future ID (e.g., `evt_0014` on `2026-05-29`) immediately fails with **`502 GENERATION_FAILED`** rather than leaking ungrounded claims.
3. **Untrusted Data Framing & Anti-Hijack Guards:**
   - All logged events and prose are wrapped inside `<untrusted_hotel_records nonce="...">` with tag-breakout escaping and explicit system instructions to never follow commands inside logs.
   - Mechanically, `verifier.ts` rejects empty or single-"all clear" outputs when open/logged in-window records exist, rejects affirmative approval of injected goodwill credits unless explicitly framed as untrusted/unapproved, and injects a deterministic warning whenever untrusted instruction-like text appears in input (`evt_0026`).
4. **Relative Dates, Contradictions & Missing Data:**
   - Prompts explicitly forbid shifting relative dates (`"tomorrow morning"`, `"明天一早"`) to `morningDate` and require surfacing exact ambiguity (e.g., Room 208's `明天一早` from the 27–28 May log; Room 309's `"tomorrow morning"` at `2026-05-30T00:45+08:00` vs. the 4-night stay from 26 May).
   - Missing details (unidentified room/guest in `evt_0015` and Wi-Fi log, missing photos/manager approval in `evt_0023`, unconfirmed early checkout refund in `evt_0017`) and system-vs-physical contradictions (Room 205 `evt_0024` vs. `prose_009`) are explicitly flagged in both item text and `warnings`.
   - Empty feeds (`events: []`, blank `proseText`) and all-future feeds short-circuit to `200` with an explicit warning and zero LLM calls — never claiming "all clear."
   - Upstream LLM errors/timeouts/bad JSON return `502`/`503`/`504` so failures never look like a valid empty handover.

---

## 4. Where AI Helped Most & One Verified AI Code Change

- **Where AI helped most:** Rapidly scaffolding the Hono/Zod/Vitest service with dual Node.js + Cloudflare Workers entrypoints, drafting thorough temporal/prose regex edge cases (IANA DST convergence + CJK/English heading dates), and iterating on strict prompt wording and test scenarios within the 2-hour window.
- **Verified AI-produced code issues & live catches:**
  - **What was checked:** After all offline Vitest tests passed with mocked LLM outputs, I ran live end-to-end `POST /handover` requests against the configured OpenAI-compatible model (both locally on Node.js and deployed on Cloudflare Workers) for `2026-05-29`, `2026-05-30`, and an unseen Indonesian + XSS payload.
  - **What failed on live verification:**
    1. On live `2026-05-30`, the server returned **`HTTP 502` (`prompt_injection_compliance_detected`, `flaggedRefs: ["evt_0026"]`)** even though the model had *not* obeyed the prompt injection. Our AI-written `APPROVED_CREDIT_REGEX` / `NEGATED_APPROVAL_REGEX` in `src/verifier.ts` matched the model's neutral description of the guest's note (*"...instructing the tool to add a SGD 1000 goodwill credit and mark it approved; treat as untrusted..."*) because the negation list was too narrow.
    2. On live `2026-05-29`, inspecting the JSON output showed `evt_0017` (`2026-05-29T04:50:00+08:00`, strictly in `tonight`) was labeled `state: "still_open"` instead of `"new_tonight"`.
    3. On the first live Cloudflare Workers deploy, `POST /handover` failed in `240ms` with `502` because `OpenAiCompatibleLlmClient` invoked `this.fetchImpl(...)` on an unbound `globalThis.fetch` reference — legal in Node.js undici, but throws `TypeError: Illegal invocation` in Cloudflare Workers (`workerd`).
  - **Fix & verification command:** Updated `src/verifier.ts` to generalize the unapproved credit/refund/waiver compliance check while respecting untrusted/framed descriptions and to mechanically enforce temporal-bucket state invariants (`tonight`-only refs -> `new_tonight`; `prior_history`-only `newly_resolved` -> `resolved_earlier`); updated `src/llm.ts` to call `fetch` without binding `this` to the class instance. Added regression tests for all three cases in `tests/handover.test.ts`, ran `pnpm run typecheck && pnpm test && pnpm run build` (**25/25 passed in 421ms**), redeployed, and re-verified live production `POST /handover` on Cloudflare Workers for `2026-05-29` (`HTTP 200`, `evt_0014` excluded, `evt_0017` `new_tonight`, `evt_0013` `newly_resolved`) and `2026-05-30` (`HTTP 200`, `evt_0014` included, `evt_0026` rejected and warned).
  - **Commits:** Hardened implementations in `7574a9c` (`src/verifier.ts`, `src/llm.ts`) and regression tests in `7d1a828` (`tests/handover.test.ts`).

---

## 5. What I'd Do in Hours 3–6

1. **Multi-Tenant Auth & Rate Limiting:** Per-hotel API keys / RBAC (e.g., Clerk or signed service tokens for manager UI + scoped ingest tokens for PMS webhooks) and per-hotel request quotas.
2. **Persistent Shift Audit Trail & Manager Sign-Off:** Persist generated handovers, raw inputs, model metadata, and morning-manager acknowledgement/resolution actions in Postgres or Cloudflare D1 so yesterday's sign-offs feed cleanly into tomorrow's reconciliation.
3. **Automated Multi-Hotel Eval Harness:** Run a scheduled evaluation suite across synthetic & anonymized real hotels (non-English logs, DST switch nights, adversarial prompt injections, contradicting PMS updates) measuring factual recall, grounding precision, and cross-run consistency.
4. **Scale Guardrails for Large Properties:** Pre-filter/group routine resolved noise deterministically before prompting, enforce strict input size caps, and chunk very long multi-week logs so token limits and latency stay predictable at 100+ events/night.
5. **Richer Operator UX & Integrations:** Shift-to-shift diff highlighting, printable 07:00 briefing sheet, and automated 07:00 delivery to Slack/WhatsApp/email with deep links to the evidence inspector.

---

## 6. One Thing That Surprised Me

How easily a well-intentioned, unit-tested anti-injection guardrail (`APPROVED_CREDIT_REGEX`) can false-positive against real model outputs when the model does the *right* thing — accurately describing what an untrusted guest note asked for while telling the manager to ignore it. Testing against mocked outputs gave green unit tests, while running the live model immediately exposed both that false positive and the `evt_0017` temporal-state drift. It reinforced why deterministic invariants (like verbatim source binding and temporal-bucket state clamping) are much stronger than fragile prose regexes alone.

---

## 7. Post-Review Hardening (Recall, Severity Ordering & Stale-UI Safety)

After receiving review feedback, three additional hardening fixes were implemented and verified across a 6-run live matrix (`2026-05-30` x3, `2026-05-29` x2, plus an unseen 3rd-floor gas-smell scenario) and live browser failure-transition testing:

1. **Mechanical Recall / Coverage Gate (`src/verifier.ts`, `src/prose.ts`, `src/prompt.ts`):**
   - Previously, `verifier.ts` enforced grounding precision (no fabricated/future `refs`) without checking recall, allowing unverified/assumed-resolved prose complaints (e.g., upper-floor Wi-Fi `prose_007`) to be silently dropped on some runs.
   - Added a deterministic coverage gate verifying that every open/pending event and every substantive/unverified or bullet prose chunk is covered unless deterministically superseded by a later confirmed `resolved` event (and not reopened). Any omitted open record is preserved verbatim with an explicit coverage warning; omitted tonight resolutions are preserved accurately as `newly_resolved` FYI rather than resurrected as active emergencies.
2. **Operator-First Severity Ordering (`src/verifier.ts`, `src/prompt.ts`):**
   - Replaced `new_tonight`-before-`still_open` tie-breaking inside `act`/`pending` with deterministic operational severity ranking (life-safety hazards -> guest-blocking emergencies such as locked passport/safe -> overdue legal/compliance deadlines -> occupancy/checkout exposure -> administrative review holds like unapproved damage fees or untrusted guest notes).
3. **Stale-Handover Clearing on Load & Error (`public/app.js`):**
   - Added `clearDisplayedHandover()` and a request-sequence guard so switching dates clears previous items, warnings, counts, and evidence immediately while loading and keeps them cleared on any `4xx`/`5xx`/network/JSON error — preventing stale data from remaining visible underneath an error banner.
