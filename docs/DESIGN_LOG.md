# Model Mixer — Design Log

Living record of **Accepted**, **In-Progress / Open**, and **Rejected / Deferred** design decisions, updated as real benchmark data comes in.

---

## Accepted

- **Standalone headless core engine (`server/`), thin UI (`src/`):** Keep all session, context-scoping, routing, trace logging, and replay logic in the headless server. Treat the web UI (and any future Project Workspace) as an application built *on top of* Model Mixer, not the core itself.
- **Zero React `useEffect` (hard-enforced via AST linter):** Enforced by `scripts/lint.mjs` on `npm run lint`, `npm test`, and `npm run build` rather than via a soft prompt/skill rule.
- **Three core scoped-context modes benchmarked against Mode 0 (full history):**
  - **Mode 1:** Orchestrator + scoped `ask_model` brief (`verbatim_constraints`, delegation cap 2/turn, `need_context` loop-back, plus `1-forced` control).
  - **Mode 2:** Patch-only Blackboard (`add` / `update` / `tombstone` with `source_turn`, frozen base snapshot + appended deltas for prefix cache stability, verbatim artifact binding).
  - **Mode 3:** Rolling Summary (`<= 500` tokens) + active window (`K = 2` turns).
- **Tiered model mixing as a core goal:** Combine **Small/Fast** (Haiku, Muse, Inkling 2 Small, Gemma 4, Flash-Lite), **Mid/Workhorse** (Sonnet, DeepSeek), and **Frontier** (Opus, GPT-4.1) across slots to optimize quality-adjusted cost and wall-clock speed (`tok/s`).
- **Multi-subscription provider mixing (`claude-cli` + OpenCode Go + OpenRouter):** Each slot in `config/models.json` can bind to its own provider (`mock`, `openrouter`, `claude-cli`, and upcoming `opencode`) so cross-provider mixes can run at `$0` incremental API cost.
- **OpenCode Go provider (`opencode-go`, MM-12):** Direct chat-completions provider (`$OPENCODE_API_KEY`, needs `x-opencode-session` + User-Agent); reports `cached_tokens`; cost recorded is `usage.opencode.list_cost` (API-equivalent). Mixed-provider runs via `--slot name=provider:model` / `--provider mixed`.
- **Re-reads metric (MM-12):** `reread_per_written` (`input_tokens / output_tokens`) is in the replay summary, CSV and `/scoreboard` ("Re-reads"). The dedicated cheap `searcher` role remains open.
- **Explicit Anthropic prompt caching on OpenRouter (`6dd5a23`) & safe `max_tokens` default (`7a8add7`):** Anthropic models via OpenRouter/Bedrock require top-level `cache_control: { type: "ephemeral" }` to cache; defaulting `max_tokens: 4096` avoids 64k output reservations triggering HTTP 402 on capped keys.
- **Strict JSON schema + verbatim artifact binding for Mode 2 (`26c7cd3`):** Schema enforcement via `--json-schema` eliminated syntax errors (`0` rejected/retried ops), and binding real session attachment contents after deltas eliminated hallucinated APIs on Turn 7.
- **M5 Artifact Registry & Monitor Triage Gate (implemented; live benchmark pending):**
  - *Artifact registry (`server/artifacts.ts`):* deterministic, zero-LLM extraction of GitHub repo/PR/issue/Actions-run URLs, generic URLs, file paths and named fenced code blocks from every user turn, attachment, assistant reply and monitor payload, in every mode (hooked once in `runTurn` + the triage gate). Deduped by (kind, normalized value) with deterministic ids (`art_N`); code blocks keep verbatim content and bump `version` when it changes. Lookups (`POST /api/sessions/:id/ask-artifacts`) send the cheap slot only a compact artifact index, never the transcript.
  - *Mode 3 verbatim binding:* artifacts not already raw in the active window or current turn are injected verbatim (`[Session artifacts (verbatim…)]`) after the rolling summary, so Mode 3 copies URLs/code instead of reconstructing them (closes the Turn 7 `worker.ts` gap).
  - *Monitor triage gate (`server/triage.ts`, `POST /api/sessions/:id/events`):* stage 1 drops payloads whose normalized sha256 equals the source's last one (no model call, `$0`); stage 2 asks the cheap slot for `ignore | note | escalate` from only a compact diff + compact session context; stage 3 logs everything to `session.monitor_events` + a `monitor_event` trace line, keeps `note`s, and runs a real main-slot turn on `escalate`. **Fail-open:** call error, invalid JSON/decision, or uncertainty wording on a non-escalate decision is coerced to `escalate` with `fail_open: true`. The prompt warns about subtle failures (`exit_code=0` with 0 tests collected, silent skips, rate-limit fallbacks).
  - *Scenario E (`npm run eval:m5`):* Naive Mode 0 coordinator vs M5 (Mode 3 + gate + registry), 2 setup turns, 8 monitor events (3 duplicates, 3 routine, 1 obvious failure, 1 subtle regression), 2 artifact lookups. Metrics: Opus turns, est/actual cost, input tokens, Re-reads, escalation recall / false negatives / false positives, lookup accuracy. Written to `data/replays/scenario-E-latest.json`, served at `GET /api/replays/m5`, shown on the Scoreboard (filter **E**). Mock runs verify plumbing only; the headline number needs a live run.
  - *API note:* `GET /api/sessions/:id/events` stays the raw trace array (the UI and tests rely on it), so the monitor audit log is `GET /api/sessions/:id/monitor-events` -> `{ events, notes }`.

---

## In-Progress / Open

- **Mode 2 semantic omission by cheap extractors (HIGH PRIORITY):** Even with 100% JSON schema compliance, `haiku` emitted a valid empty patch (`ops: []`) on Scenario A Turn 3, silently dropping Opus's root-cause discovery (`unawaited process(job)`) and causing Turn 5 & Turn 7 to fail (`3/5`). Open options to test:
  1. Promote extractor to `mid` tier (`sonnet` / `deepseek`) or use an explicit turn-delta completeness check.
  2. Have the responder itself emit `update_state` tool patches (`blackboard_update: "tool"`, already anticipated in `SPEC.md`) instead of a separate cheap extractor hop.
- **Verbatim artifact binding for Mode 3 (Rolling Summary):** Mode 3 hit `5/5` on both OpenRouter (`−5.5%`) and Claude Max (`−22.7%`), but on Turn 7 Opus noted it didn't have `worker.ts` verbatim and reconstructed it from discussion. Adding Mode 2's verbatim artifact binding to Mode 3 is a clean, low-cost reliability upgrade. **Implemented in M5 (`server/mode3.ts`); awaiting a live Scenario A re-run.**
- **Long-session post-TTL live test (Scenario D, 48 turns):** Mock runs showed Mode 2 beating Mode 0 by `28.9%` (`71.1%` cost) on Scenario D `post_ttl`. Still needs a live run once Mode 2's semantic omission is fixed.
- **Dedicated cheap `searcher` role (inspired by `lein-goedbloed/claude-orchestration-setup`):** reads noisy files, returns compact conclusions; judge it by the Re-reads metric.
- **Project Workspace application (post-core):** Top-level Chief of Staff chat + left sidebar of Projects (each with `CHARTER.md` + LLM-wiki context + optional Tracks for multi-track projects like `shrincs.review` + bounded-context milestone sessions). Keep UX human-driven (never a decision inbox/queue).

---

## Rejected / Deferred

- **Single MCP plugin replacing Modes 2 & 3 inside Claude Code / Cursor (REJECTED as a universal architecture):** Existing harnesses own their own main conversation loop and prompt cache. An MCP plugin can only implement **Mode 1 (`ask_model`)**; Modes 2 and 3 require owning the main loop (custom harness or Model Mixer's headless server).
- **Full dynamic personal eval platform right now (DEFERRED — premature abstraction):** Building a general auto-curated personal eval framework before running real-model shootouts and accumulating real daily traces risks building a meta-tool in a vacuum. Start with 10–15 frozen real tasks + pass/fail checks once the core modes are proven.
- **Building UI flare / full Grok Bot clone before proving core thesis on real models (DEFERRED):** Prove which scoped-context mode actually beats well-cached single-model Mode 0 on real models first, then invest in the daily-driver surface.
- **`google/gemini-2.5-flash` on OpenRouter (RETIRED upstream):** Returns 404 (no endpoints) on OpenRouter as of Dec 2026; replaced by `google/gemini-2.5-flash-lite` or OpenCode Go / Haiku slots.

---

## Live Benchmark Log (Verified)

### Run 1 — OpenRouter (`Sonnet 4.5` · `GPT-4.1` · `Gemini 2.5 Flash-Lite`) · Scenario A (warm)
- **Mode 0:** `$0.0611` (baseline), `33.9%` cache, `6.99s` med latency, `3/5` CPs
- **Mode 1:** `$0.0700` (`+14.7%`), `84.0%` cache, `6.13s`, `5/5` CPs (`14%` delegation)
- **Mode 1-forced:** `$0.1236` (`+102.5%`), `70.5%` cache, `9.94s`, `5/5` CPs
- **Mode 2:** `$0.0495` (`−18.9%`), `0%` cache, `6.31s`, `1/5` CPs *(cheap extractor syntax + empty artifact bugs)*
- **Mode 3:** `$0.0577` (`−5.5%`), `0%` cache, `5.85s`, `5/5` CPs

### Run 2 — Claude Max via `claude-cli` (`Sonnet` · `Opus` · `Haiku`) · Scenario A (warm, `$0` billed)
- **Mode 0:** `$0.3023` equiv list (baseline), `0.0%` cache, `11.3s`, `4/5` auto / `5/5` spot-checked CPs
- **Mode 1:** `$0.2221` (`−26.5%`), `57.6%` cache, `10.0s`, `5/5` CPs *(`0%` delegation — ran as single-model Sonnet)*
- **Mode 1-forced:** `$0.6861` (`+126.9%`), `51.0%` cache, `24.6s`, `5/5` CPs
- **Mode 2:** `$0.2292` (`−24.2%`), `18.3%` cache, `16.3s`, `3/5` CPs *(0 schema errors + verbatim `worker.ts`, but Haiku emitted `ops: []` on T3)*
- **Mode 3:** `$0.2338` (`−22.7%`), `2.3%` cache, `13.6s`, `5/5` CPs *(cleanest apples-to-apples winner)*

### Run 3 — Mixed: OpenCode Go `glm-5.3-flash` (main, cheap) + `claude-cli` `opus` (specialist) · Scenario A (warm, $0 billed, list-equivalent cost)
- **Mode 0:** `$0.2268` (baseline), `12.5%` cache, `16.4s`, `4/5` CPs *(CP-A2: Opus T3 framed it as stale re-queue without naming the missing await)*
- **Mode 1:** `$0.0035` (`−98.5%`), `54.9%` cache, `14.2s`, `5/5` CPs *(`0%` delegation — GLM answered every turn itself, so this is GLM-only, not a mix)*
- **Mode 1-forced:** `$0.2047` (`−9.7%`), `49.7%` cache, `28.6s`, `4/5` auto / `5/5` spot-checked *(CP-A5 false negative: grader trips on the comment "we can't change the queue library"; code does `await Promise.allSettled`)*
- **Mode 2:** `$0.1402` (`−38.2%`), `5.7%` cache, `17.5s`, `3/5` CPs *(GLM extractor again emitted `ops: []` on T3)*
- **Mode 3:** `$0.2826` (`+24.6%`), `0%` cache, `29.0s`, `5/5` CPs *(Opus T7 wrote 6,992 output tokens in 58s)*
