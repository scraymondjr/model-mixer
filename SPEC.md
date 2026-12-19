# SPEC — Multi-Model Scoped-Context Lab testbench

A lightweight local app. You chat in one thread, pick a context mode and a model, and inspect exactly what each model call received and what it cost.

## 1. Goals and non-goals

**Goals**
- One chat UI with a mode toggle for Modes 0–3, a model picker per turn and a per-call Inspector.
- Fair comparison: the same scenario, the same models and the same turns across modes.
- Honest accounting: every model call, including orchestrator hops, specialists, updaters and summarizers, is logged with tokens, cache, latency and cost.

**Non-goals (this morning):** auth, multi-user, hosting, agents with file or shell tools, streaming polish, a plugin system, a database server.

## 2. Stack

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node 20+ with TypeScript | Already on the machines, no extra toolchain |
| Server | Hono on `@hono/node-server` (or plain `node:http`) | Tiny, serves the API and static UI |
| UI | Vite + React + TypeScript | Fast dev server, small footprint |
| Storage | JSONL files in `data/sessions/<id>.jsonl` + `data/sessions/<id>.state.json` | Zero setup, easy to inspect and export |
| Providers | `mock` (offline, canned replies) + `openrouter` (default) + optional `direct` adapters | Build and test with no spend; one gateway reaches every model |
| Streaming | Server-sent events for the visible reply only | Keeps time-to-first-token measurable |

No Docker. Target under ~150 MB of `node_modules` and a few MB of traces.

## 3. Configuration

`.env` (git-ignored; `.env.example` committed):

```
OPENROUTER_API_KEY=
ANTHROPIC_API_KEY=
OPENAI_API_KEY=
GEMINI_API_KEY=
```

`config/models.json`:

```json
{
  "slots": {
    "main":       { "provider": "openrouter", "model": "<pick in M0>", "price_in_per_m": null, "price_cached_in_per_m": null, "price_out_per_m": null },
    "specialist": { "provider": "openrouter", "model": "<different provider from main>", "price_in_per_m": null, "price_cached_in_per_m": null, "price_out_per_m": null },
    "cheap":      { "provider": "openrouter", "model": "<small fast model>", "price_in_per_m": null, "price_cached_in_per_m": null, "price_out_per_m": null }
  },
  "defaults": { "mode": 0, "window_turns": 2, "summary_target_tokens": 500, "max_delegations_per_turn": 2, "budget_usd": 2.0 }
}
```

Prices: use the cost OpenRouter reports when available; otherwise compute from these fields; otherwise log `cost_usd: null`. The bot fills in prices in M0 from the provider pages. `mock` costs 0.

## 4. Provider adapter

```ts
interface ChatRequest {
  model: string;
  messages: { role: "system" | "user" | "assistant" | "tool"; content: string; tool_call_id?: string; tool_calls?: ToolCall[] }[];
  tools?: ToolDef[];
  response_format?: { type: "json_schema"; json_schema: object };
  max_tokens?: number;
  temperature?: number;
  cache_hint?: "auto";            // direct Anthropic adapter adds cache_control on the stable prefix
}
interface ChatResult {
  text: string;
  tool_calls: ToolCall[];
  usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number; cost_usd: number | null };
  latency_ms: number;             // request start to full response
  ttft_ms: number | null;         // first streamed token
  raw_request: unknown;           // exact body sent, for the Inspector (keys stripped)
  raw_response: unknown;
}
interface Provider { name: string; chat(req: ChatRequest, onToken?: (t: string) => void): Promise<ChatResult>; }
```

**Cached tokens:** OpenRouter returns `usage.prompt_tokens_details.cached_tokens`. Direct Anthropic returns `cache_read_input_tokens`. OpenAI returns `prompt_tokens_details.cached_tokens`. If a provider omits it, log 0 and mark `cache_reported: false`.

## 5. Session model

```ts
interface Session {
  id: string;
  mode: 0 | 1 | 2 | 3;
  scenario?: "A" | "B" | "C" | "D";
  transcript: Turn[];             // full history, always kept on disk for inspection and scoring
  blackboard?: Blackboard;        // Mode 2
  summary?: { text: string; covers_through_turn: number };  // Mode 3
  attachments: Record<string, string>;  // name -> text, e.g. "worker.ts"
}
interface Turn { index: number; role: "user" | "assistant"; model?: string; text: string; attachments?: string[]; }
```

A mode switch mid-session is allowed (needed for Scenario C's manual switch). The switch itself is logged as an event.

## 6. Mode behavior

### Mode 0 — Full history (control)
The picked model gets `system` + every prior turn + the current turn, including any attachments. Switching models means the new provider reads the whole prefix cold. That is exactly the cache thrashing being measured. Because Mode 0 only appends turns, its prefix stays stable and later turns on the same model can be served from cache. **Well-cached Mode 0** (append-only, prompt caching on, cache reported) is the efficiency baseline every other mode is compared against.

### Mode 1 — Orchestrator + scoped brief
1. The **main** model gets the full chat (it keeps its warm cache) plus the `ask_model` tool.
2. It may call `ask_model` up to `max_delegations_per_turn` times. Each call goes to the named slot with **only** the brief, the named files and an optional short context excerpt. No transcript.
3. The specialist's reply comes back as a tool result, and the main model writes the final answer to you. If the specialist lacks context, it may reply `need_context: <what is missing>` instead of answering. `main` then answers that request from the transcript (still only a scoped excerpt, never the transcript) and calls it again. This counts toward `max_delegations_per_turn`.
4. The Inspector shows every hop.

`ask_model` tool definition:

```json
{
  "type": "function",
  "function": {
    "name": "ask_model",
    "description": "Delegate a focused subtask to another model. It cannot see this chat, so the brief must be self-contained: goal, constraints, relevant facts already established, and the expected output format.",
    "parameters": {
      "type": "object",
      "required": ["slot", "task", "brief"],
      "properties": {
        "slot": { "type": "string", "enum": ["specialist", "cheap", "main"] },
        "task": { "type": "string", "description": "One-line label, e.g. 'critique the spec' or 'extract table from log'." },
        "brief": { "type": "string", "description": "Self-contained instructions and context for the specialist." },
        "files": { "type": "array", "items": { "type": "string" }, "description": "Attachment names to include verbatim." },
        "context_excerpt": { "type": "string", "description": "Optional short quote of earlier decisions the specialist needs." },
        "verbatim_constraints": { "type": "array", "items": { "type": "string" }, "description": "Constraints, preferences and decisions the specialist must respect, quoted word for word from the chat with their turn number, e.g. 'T7: I like short answers'. Quote them; do not paraphrase." },
        "output_format": { "type": "string", "description": "e.g. 'bulleted issues ranked by severity' or 'JSON {decision, reasons}'." }
      }
    }
  }
}
```

Orchestrator system prompt (append to base):

```
You can delegate to other models with ask_model. Delegate when a subtask benefits from a different model (deep critique, bulk extraction, independent code review) or when the material is long and noisy. The specialist cannot see this conversation: put every constraint, decision and fact it needs into the brief, quoting constraints, preferences and decisions word for word (with turn numbers) in verbatim_constraints rather than paraphrasing them, and attach files by name instead of pasting long text when possible. Keep briefs tight. Use the specialist's answer critically, and tell the user briefly what you delegated.
```

#### Mode 1-forced — benchmark variant (fixes the Mode 1 loophole)
In plain Mode 1 the orchestrator decides whether to delegate, so `main` can answer by itself or paraphrase the specialist. The trace then measures `main`, not the picked slot. **Mode 1-forced** removes that choice:
1. `main` writes the scoped brief for the current turn: `task`, `brief`, `files`, `verbatim_constraints`, `context_excerpt`. It does not answer the turn.
2. The **scripted slot** for that turn (M, S or C) answers from **only** that brief and the named files. Its reply is the visible answer. `main` does not rewrite it.
3. `need_context` works as in Mode 1.

Replay flag: `--forced-delegation` (also `forced_delegation: true` in `scenarios/*.json`). Turns where the scripted slot is `main` still answer from the brief only, so the brief itself is what gets tested.

**Logging:** every Mode 1 turn (plain or forced) records `delegated: boolean` on its `turn_summary`. It is `true` only if a slot other than the orchestrator produced the answer from a brief. This shows how often the specialist actually answered and how often `main` answered itself. Forced turns log `forced_delegation: true`.

### Mode 2 — Blackboard (shared state)
1. The harness builds the prompt from the state keys relevant to the picked model, plus the current user turn and any attachments on it. It never includes the raw chat.
2. The picked model replies, then a **state update** is applied as a **patch**. Default is a cheap **extractor** call that returns patch operations. The alternative is a model-emitted `update_state` tool call (config flag `blackboard_update: "extractor" | "tool"`; build `extractor` first).
3. The updated state is saved and shown in a State panel.

**Patch-only, cache-friendly state**
- The extractor never rewrites the whole state. It returns only the changes, each one of `add`, `update` or `tombstone`, each with `source_turn` provenance. A reversal tombstones the old item and adds the new one, so nothing is silently dropped.
- **Deterministic serialization:** fixed key order (schema order), sorted ids within lists, stable formatting. The same state always serializes to the same bytes.
- **Append-only prompt layout:** the responder prompt is `system` + a **base snapshot** (canonical JSON, frozen) + the **deltas since that snapshot, appended in turn order** + the current turn. New deltas go at the end, so the prefix stays stable and cacheable.
- **Compaction:** when appended deltas pass `state_compact_delta_tokens` (default 1500), they are folded into a new base snapshot. Compaction is logged as a `state_compact` event because it resets the cacheable prefix.
- The State panel shows the materialized state (base + deltas, tombstones hidden but kept on disk). The saved `*.state.json` keeps the base, the deltas and the tombstones.

Patch format returned by the extractor:

```json
{ "ops": [
  { "op": "add",       "key": "constraints", "value": "string", "source_turn": 6 },
  { "op": "update",    "key": "hypotheses",  "id": "h1", "value": { "status": "likely" }, "source_turn": 4 },
  { "op": "tombstone", "key": "decisions",   "id": "d1", "reason": "user reversed it", "source_turn": 7 }
] }
```

Blackboard state schema:

```json
{
  "version": 1,
  "goal": "string",
  "constraints": ["string"],
  "confirmed_facts": [{ "id": "f1", "text": "string", "source_turn": 3 }],
  "ruled_out": [{ "id": "r1", "text": "string", "reason": "string", "source_turn": 5 }],
  "hypotheses": [{ "id": "h1", "text": "string", "status": "open | likely | unlikely", "evidence": "string" }],
  "decisions": [{ "id": "d1", "text": "string", "rationale": "string", "source_turn": 7 }],
  "open_questions": ["string"],
  "artifacts": [{ "id": "a1", "name": "worker.ts", "kind": "code | doc | table | note", "content": "string", "updated_turn": 9 }],
  "preferences": ["string"],
  "updated_turn": 9
}
```

Key selection: by default send all keys, since a full state is still small. Optional `key_filter` per slot can drop `artifacts` not referenced by name. Artifacts are referenced by name in prompts, and the full content is included only for artifacts named in the current turn or the last decision.

Extractor prompt (cheap slot, JSON output):

```
You maintain a shared state object for a multi-model chat. Given the CURRENT STATE, the latest USER TURN and the ASSISTANT REPLY, return ONLY the changes as a JSON patch: { "ops": [ { "op": "add" | "update" | "tombstone", "key", "id"?, "value"?, "reason"?, "source_turn" } ] }. Do not return the full state.
Rules: add new facts to confirmed_facts with source_turn; move disproven ideas to ruled_out with a reason; record explicit user decisions and constraints; keep preferences the user stated about style or format; update artifacts when code or documents change (keep the latest full content); remove open_questions that were answered. Never drop a constraint or decision unless the user reversed it; record a reversal as a tombstone with a reason plus the new item. If nothing changed, return { "ops": [] }. Do not invent facts.
```

Responder system prompt:

```
You are one of several models collaborating through a shared state object. Treat the state as the source of truth for the goal, constraints, facts, ruled-out ideas, decisions and preferences. Do not re-propose anything in ruled_out unless new evidence overturns it; if so, say why. Answer the current user turn.
```

### Mode 3 — Rolling summary + active window
1. The picked model gets `system` + `[Summary of earlier conversation]` + the last `window_turns` turns (user+assistant pairs, default 2) + the current turn.
2. After the reply, if more than `window_turns` turns have fallen out of the window since `covers_through_turn`, the **cheap** model refreshes the summary in the background. The next turn waits for it only if it is still running.
3. The user can switch models manually at any turn.

Summarizer prompt:

```
Update the running summary of a conversation. Input: PREVIOUS SUMMARY and NEW TURNS that are leaving the active window.
Write an updated summary of at most 500 tokens with these labeled parts:
GOAL / CONSTRAINTS / DECISIONS (with reasons) / FACTS ESTABLISHED / TRIED AND REJECTED (what and why) / USER PREFERENCES (style, format, tone) / OPEN QUESTIONS / CURRENT ARTIFACT (name + one-line state).
Keep exact values the user gave (numbers, names, limits, phrases). Keep rejected approaches so they are not suggested again. Drop small talk. Output only the summary.
```

## 7. Inspector (per call)

For every model call, the UI shows a row in a side panel, expandable to detail:

| Field | Notes |
|---|---|
| turn, mode, role | role = `responder` / `orchestrator` / `specialist` / `extractor` / `summarizer` |
| model, provider | |
| **exact prompt** | full messages array as sent, with a copy button |
| input tokens, cached input tokens, output tokens | plus `cache_reported` |
| context size vs Mode 0 | input tokens for this turn ÷ Mode 0 input tokens for the same turn (replay only) |
| cached % | `cached_input_tokens ÷ input_tokens` for this call |
| latency, TTFT | ms |
| cost | USD |
| state snapshot / summary text | Mode 2 / Mode 3, as of that call |

A session header shows totals: calls, input tokens, cached tokens, cached %, output tokens, cost, calls per visible turn and wall time. For Mode 1 turns it also shows `delegated`. **Export** downloads the session JSONL.

## 8. Trace format (JSONL, one line per event)

```json
{"ts":"2026-12-19T17:02:11.120Z","session":"s_01","event":"call","turn":6,"mode":2,"role":"responder","provider":"openrouter","model":"...","request_messages":[{"role":"system","content":"..."}],"response_text":"...","tool_calls":[],"usage":{"input_tokens":812,"cached_input_tokens":0,"output_tokens":240,"cost_usd":0.0012,"cache_reported":true},"latency_ms":2310,"ttft_ms":640,"state_after":{}}
{"ts":"...","session":"s_01","event":"mode_switch","turn":7,"from":3,"to":3,"model_from":"a","model_to":"b"}
{"ts":"...","session":"s_01","event":"user_turn","turn":7,"text":"...","attachments":["worker.ts"]}
{"ts":"...","session":"s_01","event":"turn_summary","turn":7,"mode":1,"visible_slot":"specialist","calls":2,"input_tokens":5210,"cached_input_tokens":4096,"cached_pct":0.79,"cost_usd":0.0041,"cache_state":"warm","delegated":true,"forced_delegation":false}
{"ts":"...","session":"s_01","event":"state_patch","turn":7,"mode":2,"ops":[{"op":"tombstone","key":"decisions","id":"d1","reason":"user reversed it","source_turn":7}]}
{"ts":"...","session":"s_01","event":"error","turn":7,"message":"..."}
```

Per-call lines also carry `cached_pct`. `cache_state` on `turn_summary` is `cold`, `warm` or `post_ttl` (see SCENARIOS.md cache-state rules). `delegated` and `forced_delegation` appear on Mode 1 turns only.

## 9. Replay runner

`npm run replay -- --scenario A --modes 0,1,2,3 [--forced-delegation] [--cache cold|warm|post_ttl] [--mock]`

- Reads `scenarios/A.json` (generated from SCENARIOS.md: turns, attachments, model per turn, checkpoints, idle gaps). Scenarios A–D.
- Starts a fresh session per mode and sends the scripted turns in order with the scripted model picks.
- Writes `data/replays/<scenario>/<mode>.jsonl` and `data/replays/<scenario>/summary.csv` with per-mode totals.
- `--forced-delegation` runs Mode 1 as Mode 1-forced. `--cache` records the cache state of the run. For `post_ttl`, the runner honors `[idle: beyond cache TTL]` markers in the scenario and waits past the configured cache TTL (`cache_ttl_s` per slot in `config/models.json`).
- A scoreboard page (`/scoreboard`) shows per scenario × mode: **cost (primary, incl. cached pricing and all overhead calls)**, cost relative to well-cached Mode 0, `cached_pct`, `calls_per_visible_turn`, `cost_per_passed_checkpoint`, total input tokens, median latency, Mode 1 delegation rate, and checkpoint pass/fail (filled by the bot's scoring pass into `data/replays/<scenario>/scores.json`).

Determinism: temperature 0 where supported. Replays are still not identical across runs, so record the run time and model ids.

## 10. UI layout

```
+---------------------------+-----------------------------+
| Mode [0|1|2|3]  Model [v] | Inspector | State | Summary |
| Chat transcript           | call list, click to expand  |
| [Topics] (optional)       |                             |
|                           | exact prompt, tokens, cost  |
| [ message box ] [Attach]  | totals + Export JSONL       |
+---------------------------+-----------------------------+
```

Model picker: per turn, from the configured slots. Scenario loader: pick A, B, C or D to preload attachments and show the next scripted turn as a hint (never auto-send in the UI).

## 10a. Efficiency metric: cached dollar cost

- **Primary efficiency metric:** actual **dollar cost**, including cached-input pricing and **every** overhead call (orchestrator, brief writer, specialist, `need_context` retries, extractor, summarizer), relative to a **well-cached Mode 0** run of the same scenario under the same cache state.
- Raw input tokens and context size vs Mode 0 stay as secondary, diagnostic numbers.
- Report per scenario × mode: `cached_pct`, `calls_per_visible_turn`, `cost_per_passed_checkpoint` (= total cost ÷ checkpoints passed), plus `cost_vs_cached_mode0`.
- Mock runs cost 0 and return canned replies, so they verify plumbing and logging only, never cost or fidelity.

## 10b. UI-only Topic Map (optional, V1.5)

A side panel that lists the distinct topics covered in the session: title, turn range, slot(s) used and a one-line recap, each linking to its turns. It is built **out of band** from the stored transcript and is **never added to any model's prompt**, so it costs zero model context. It addresses "remembering the topics in one session" without changing the benchmark. Default: built by simple rules or heuristics from the transcript. If a model labels the topics, that call runs out of band, is logged like any other call, and its output stays out of every chat prompt. Not required for C1–C6.

## 10c. Deferred / Phase 2 (out of scope for V1)

Do not build these until single-session scoped spin-outs have shown they beat well-cached Mode 0 on cost and implicit-constraint fidelity:

| Deferred | Why deferred |
|---|---|
| **Attention Queue** | Risk of becoming a second inbox that gets ignored |
| **Linked Triage Threads** | Adds calls and context surfaces; fold-back can drop or inject context |
| **Cross-Chat Bus** (and cross-chat search) | Peer-to-peer loops, stale state and recall misses are untested |

## 11. Milestones and acceptance checks

| # | Build | Done when |
|---|---|---|
| **C1** | Scaffold: server + Vite UI, config, mock + OpenRouter adapters, session JSONL | `npm run dev` opens the UI; a mock reply appears; a JSONL line is written |
| **C2** | Mode 0 + model picker + Inspector + export | Mode 0 chat works; Inspector shows exact prompt, tokens incl. cached, latency, cost; Export downloads JSONL. Each call logs `cached_pct`; each turn writes a `turn_summary` with calls, cached % and cost |
| **C3** | Mode 1 orchestrator + `ask_model` | A delegation shows as orchestrator + specialist rows; the specialist prompt contains no transcript beyond the brief and files; max 2 delegations per turn. Briefs carry `verbatim_constraints`; a specialist `need_context` reply is answered with a scoped excerpt; every Mode 1 turn logs `delegated`; `--forced-delegation` makes the scripted slot answer from `main`'s brief |
| **C4** | Mode 2 blackboard + extractor | State panel updates after each turn; responder prompt contains only state + current turn; state persists to `*.state.json`. The extractor returns patch ops only (add/update/tombstone with `source_turn`); serialization is deterministic; the responder prompt is base snapshot + appended deltas, and a compaction logs `state_compact` |
| **C5** | Mode 3 rolling summary + window | Summary panel shows the recap; the prompt contains recap + last 2 turns only; summarizer calls are logged as `summarizer` |
| **C6** | Replay runner + scoreboard | `npm run replay -- --scenario A --modes 0,1,2,3 --mock` produces 4 traces + summary.csv; scoreboard renders. Supports `--forced-delegation`, `--cache` and Scenario D idle markers; `summary.csv` and the scoreboard report cost vs well-cached Mode 0, `cached_pct`, `calls_per_visible_turn`, `cost_per_passed_checkpoint` and the Mode 1 delegation rate |

Each milestone ends with a short demo note (what to click, what to see) and stops for review.
