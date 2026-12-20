# Multi-Model Scoped-Context Lab

One chat for you, while each model sees only the slice of context it needs. This morning's project builds a small local testbench that runs the same scripted conversations through four context modes, and logs exactly what every model saw, how many tokens it used, how long it took and what it cost.

| Mode | Name | What the model sees each turn |
|---|---|---|
| **0** | Full history (control) | The whole transcript, whatever model is picked. This is the baseline for tokens, cache and cost. |
| **1** | Orchestrator + scoped brief | The main model keeps the full chat and a warm cache. It delegates through `ask_model(model, brief, files?)`, and the specialist sees only the brief and the files it was given. |
| **2** | Blackboard (shared state) | The picked model sees only the relevant state keys plus the current turn, never the raw chat, and writes its updates back to the state. |
| **3** | Rolling summary + active window | A cheap model keeps a ~500-token recap. The picked model sees the recap plus the last 1–2 turns. |

**Mode 1-forced** is a benchmark variant of Mode 1: `main` only writes the scoped brief and the picked slot answers from it, so the trace measures the picked slot rather than `main` answering itself. Efficiency is scored on **dollar cost with cached-input pricing and all overhead calls**, relative to a well-cached Mode 0.

## Morning roadmap (about 3.5 h)

| Milestone | Time | Outcome | Grok Bot | Claude Code | You |
|---|---|---|---|---|---|
| **M0 Setup** | 15 min | Project folder, keys, model slots, mode plan agreed | Walk you through the spec, confirm model slots and which API key is used, answer questions | — | Pick 3 models (main, specialist, cheap), put the key in `.env` |
| **M1 Skeleton + Mode 0 + Inspector** | 50 min | Local web app, mode toggle, model picker, Mode 0, mock provider, per-call Inspector, JSONL trace | Review the M1 demo against SPEC acceptance checks | Build milestones C1–C2 | Try Mode 0 with one scenario turn |
| **M2 Scoped modes 1–3** | 60 min | `ask_model` delegation, blackboard with updater, rolling summary | Supply the prompts and schemas, check traces for context leaks | Build C3–C5 | Spot-check what each mode sent |
| **M3 Replay runner + scenarios** | 40 min | `npm run replay` drives SCENARIOS A–C through all 4 modes; scoreboard page | Write the checkpoint-scoring pass over the exported traces | Build C6 | Launch the replays |
| **M4 Score + decide** | 30 min | Filled scorecard, findings, next-experiment pick | Score fidelity at each checkpoint, build the comparison charts | Fix blockers only | Rate "Feel", choose the winner or a follow-up |

If time runs short, M3 can be done by hand: paste the scenario turns yourself and export the trace.

## Division of labor

- **Grok Bot (new project bot):** research, spec clarifications, prompts and schemas, eval design, trace inspection, scoring and charts, coordination.
- **Claude Code:** building only, following `CLAUDE_BRIEF.md` milestone by milestone. It doesn't do research or scoring.
- **You:** decisions (models, budget), trying the app, the Feel rating, and the final call.

## Success criteria

1. The app runs locally with one command (`npm run dev`), with no Docker and no hosting.
2. All 4 modes work with the mode toggle, and the Inspector shows the **exact prompt** each call received.
3. Scenarios **A and B** ran through all 4 modes, live or replayed (C if time allows).
4. Every call logs input, cached and output tokens, latency and cost to JSONL.
5. Each mode has checkpoint fidelity scores, token totals relative to Mode 0, latency and a Feel rating.
6. You can say which mode is worth pursuing, and where each one dropped context.

## Files

| File | What it is |
|---|---|
| `SPEC.md` | Technical spec: stack, modes, schemas, Inspector, trace format, milestones |
| `SCENARIOS.md` | Replay scripts A–D with exact turns and checkpoints, plus the 1–5 rubric (D = long-horizon + idle-gap + targeted spin-out) |
| `CLAUDE_BRIEF.md` | Copy-paste kickoff prompt for Claude Code |

## Scope notes

- **Optional, V1.5 — UI-only Topic Map:** a side panel listing the distinct topics covered in a session, built out of band from the stored transcript. It is never added to any model's prompt, so it costs zero model context.
- **Deferred / Phase 2 (out of scope for V1):** Attention Queue, Linked Triage Threads, and Cross-Chat Bus. These wait until single-session scoped spin-outs show they beat well-cached Mode 0.
- Design stays harness-agnostic and model-agnostic: role slots (`main`, `specialist`, `cheap`) and portable primitives only.

## Constraints

- Runs locally on the MacBook Air: light on RAM and disk, keys stay in a git-ignored `.env`.
- Free tiers first. A mock provider lets you build and test with zero API spend.
- Everything stays local in this folder. No repo, push or deploy unless you decide otherwise.

## OpenCode Go, mixed-provider runs and the Re-reads metric

- **`opencode-go` provider** (`server/providers/opencode.ts`): OpenAI chat-completions against `https://opencode.ai/zen/go/v1` (override with `OPENCODE_GO_BASE_URL`), auth via `OPENCODE_API_KEY`. Each call sends `x-opencode-session: <session id>` and `User-Agent: model-mixer/0.1`. Cached tokens come from `usage.prompt_tokens_details.cached_tokens`; cost is `usage.opencode.list_cost` (API-equivalent, the subscription bills $0). Model id per slot: `opencode_model` in `config/models.json`.
- **Mixed providers per run**: `--slot <name>=<provider>:<model>` (repeatable; split on the first `:`, so ids like `anthropic/claude-sonnet-4.5` work), e.g.
  `npm run replay -- --scenario A --modes 0,3 --slot main=opencode-go:glm-5.3-flash --slot specialist=claude-cli:opus --slot cheap=opencode-go:glm-5.3-flash`.
  `--provider mixed` means "each slot keeps its configured/overridden provider" (same as omitting it); `--provider opencode-go` forces all slots. Precedence: `MMCL_FORCE_MOCK` / `--mock` > `--slot` > `--provider` > config. The API takes `slots: {main: "opencode-go:glm-5.3-flash"}` on `POST /api/replays/run`. Summaries record `providers` per slot next to `models`.
- **Re-reads** (`reread_per_written` = input tokens / output tokens, 2 decimals): input tokens read per output token written; in the summary JSON/CSV and the `/scoreboard` "Re-reads" column.

## M5: artifact registry, monitor triage gate, Scenario E

Everything below is headless (`server/`); the UI only renders it (Inspector **Artifacts** / **Monitors** tabs, Scoreboard filter **E**).

- **Artifact registry** (`server/artifacts.ts`): every turn in every mode (user text, attachments, assistant reply) and every monitor payload is scanned deterministically (no LLM) for GitHub repo / PR / issue / Actions-run URLs, other URLs, file paths and named code blocks. Stored on `session.artifacts` (deduped, `art_N` ids, `version` bumps when a code block changes). Mode 3 injects them verbatim after the rolling summary.
- **Monitor triage gate** (`server/triage.ts`): identical payloads (sha256 of the whitespace-normalized text, per source) are dropped without a model call; changed ones are triaged by the cheap slot (`ignore | note | escalate`, fail-open to `escalate`); escalations run a real main-slot turn.

| Endpoint | Body | Returns |
| --- | --- | --- |
| `GET /api/sessions/:id/artifacts` | | `{ artifacts }` |
| `POST /api/sessions/:id/ask-artifacts` | `{ question }` | `{ answer, matched_ids, usage, latency_ms, model, provider }` (cheap slot, compact index only) |
| `POST /api/sessions/:id/events` | `{ source, kind, payload, label? }` | `{ event, reply? }` (`reply` is the main turn when escalated) |
| `GET /api/sessions/:id/monitor-events` | | `{ events, notes }` (`GET .../events` remains the raw trace array) |
| `GET /api/replays/m5` | | Scenario E summary (404 until `npm run eval:m5` has run) |

- **Scenario E benchmark**: `npm run eval:m5 -- [--provider mock|openrouter|claude-cli|opencode-go|mixed] [--slot name=provider:model ...] [--out dir]` (mock when no provider/slot is given). Runs a Naive Mode 0 coordinator and the M5 strategy over the same 2 setup turns, 8 monitor events and 2 artifact lookups, and writes `data/replays/scenario-E-latest.json` (+ traces under `data/replays/E/`).
