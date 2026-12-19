# CLAUDE_BRIEF — kickoff prompt for Claude Code

Paste everything inside the block into Claude Code, started in `/workspace/multi-model-chat/` (or the same folder on the Mac).

```
You are building a small local testbench called "Multi-Model Scoped-Context Lab".

Read first, fully:
- SPEC.md       (stack, modes 0-3, schemas, Inspector, trace format, milestones C1-C6)
- SCENARIOS.md  (replay scripts A-D and the scoring rubric; C6 turns these into scenarios/*.json)
- README.md     (roadmap and success criteria)

Rules:
1. Build only. Do not redesign the experiment, add features not in SPEC.md, or do research. If the spec is ambiguous, pick the simplest option that satisfies it and list the assumption in your milestone note.
2. Keep it lightweight: Node 20+ / TypeScript, Hono server, Vite + React UI, JSONL files for storage. No Docker, no database server, no heavy frameworks.
3. Work one milestone at a time: C1 -> C2 -> C3 -> C4 -> C5 -> C6. After each, run the checks, write a short note (what was built, how to verify it, assumptions, known issues), and STOP for review before starting the next.
4. Everything must work offline with the "mock" provider. Never print, log, or write API keys; read them only from .env; keep .env out of version control.
5. Log every model call (responder, orchestrator, brief writer, specialist, extractor, summarizer) to the session JSONL with the exact request messages, input/cached/output tokens, cached_pct, latency, TTFT, and cost. Write one turn_summary line per visible turn (calls, cached_pct, cost_usd, cache_state; plus delegated and forced_delegation on Mode 1 turns).
6. The key correctness property: in Modes 1 (specialist), 2, and 3 the prompt sent to a model must NOT contain the raw transcript beyond what the mode allows. Add a small test per mode that asserts this on a mock session.
7. Do not create remote repos, push, deploy, or contact any service other than the configured model APIs.
8. Do not build the UI-only Topic Map (optional, V1.5) or anything listed under "Deferred / Phase 2" in SPEC.md (Attention Queue, Linked Triage Threads, Cross-Chat Bus) unless asked.

Milestones and "done when" (from SPEC.md section 11):
- C1 Scaffold: server + UI, config, mock + OpenRouter adapters, session JSONL. Done when npm run dev opens the UI, a mock reply appears, and a JSONL line is written.
- C2 Mode 0 + model picker + Inspector + export. Done when the Inspector shows the exact prompt, tokens incl. cached, latency, cost, and Export downloads the JSONL; each call logs cached_pct and each turn writes a turn_summary.
- C3 Mode 1 orchestrator + ask_model. Done when delegations appear as orchestrator + specialist rows, the specialist sees only brief + named files + excerpt, and max 2 delegations per turn. Also: ask_model accepts verbatim_constraints (constraints quoted word for word), a specialist may reply need_context and gets a scoped excerpt back, every Mode 1 turn logs delegated, and --forced-delegation runs Mode 1-forced (main writes the brief, the scripted slot answers from it).
- C4 Mode 2 blackboard + cheap extractor. Done when the State panel updates each turn, the responder prompt is state + current turn only, and state persists. The extractor returns patch ops only (add/update/tombstone with source_turn), never the full state; state serialization is deterministic; the responder prompt is a frozen base snapshot + deltas appended at the end; compaction is logged as state_compact.
- C5 Mode 3 rolling summary + window. Done when the prompt is recap + last 2 turns, the Summary panel shows the recap, and summarizer calls are logged.
- C6 Replay runner + scoreboard. Done when "npm run replay -- --scenario A --modes 0,1,2,3 --mock" writes 4 traces + summary.csv and /scoreboard renders. Also supports --forced-delegation, --cache cold|warm|post_ttl and Scenario D idle markers; summary.csv and the scoreboard report cost (cached pricing, all overhead calls) vs well-cached Mode 0, cached_pct, calls_per_visible_turn, cost_per_passed_checkpoint, and the Mode 1 delegation rate.

Start with C1. Before writing code, reply with a 5-10 line plan for C1 and any questions.
```

## Review checklist for the bot after each milestone

| Milestone | Check |
|---|---|
| C1 | Runs with one command; mock works; no key in logs |
| C2 | Inspector prompt equals the logged `request_messages`; cached tokens parsed; `cached_pct` and `turn_summary` written |
| C3 | Specialist prompt has no transcript; delegation cap works; `verbatim_constraints` present in briefs; `need_context` handled; `delegated` logged; Mode 1-forced answer comes from the scripted slot, not `main` |
| C4 | Responder prompt = state + current turn; constraints survive 3+ turns in mock; extractor returns patch ops only; unchanged state serializes byte-identical; deltas appended after the base snapshot |
| C5 | Prompt = summary + last 2 turns; summary ≤ ~500 tokens |
| C6 | Replay produces all modes (incl. Mode 1-forced); totals include overhead calls; cost vs well-cached Mode 0, `cached_pct`, `calls_per_visible_turn`, `cost_per_passed_checkpoint` reported; Scenario D idle marker honored |
