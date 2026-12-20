# Model Mixer — Canonical Glossary & Scoped-Context Contract

Shared vocabulary for the Model Mixer engine, benchmark harness, and Agent Workspace. Prefer these exact terms in specs, code, UI labels, and audit reports.

---

## 1. Execution & Measurement Terms

| Term | Definition |
| --- | --- |
| **Session** | A long-running workspace or chat history spanning many episodes over hours or days. |
| **Episode** | One trigger-to-completion unit: everything from a single **Wake** through all resulting LLM calls and tool steps until the agent stops and yields control. One episode can contain many LLM calls. |
| **Wake** | The event that initiates an episode (`human`, `monitor`, `subagent_done`, `checkin`, `bg_shell`, `system`). |
| **Turn / Call** | One single LLM API request/response inside an episode. |
| **Re-reads / Written** | Cumulative input tokens divided by cumulative output tokens (`reread_per_written`). Measures the context-retransmission tax of an architecture. |

```mermaid
flowchart LR
  S[Session] --> E[Episode · 1 Wake]
  E --> C1[LLM Call 1 + tools] --> C2[LLM Call 2 + tools] --> Y[Yield / Reply]
```

---

## 2. Scoped Contexts (`scope:<id>` & `scope:*`)

Every chat — including the main coordinator — is a concrete **Scope**. Scopes are **out-of-context by default, pullable on demand**: neither the coordinator nor sibling chats auto-load another scope's raw transcript.

```mermaid
flowchart LR
  Q[Any Chat / Scope] -->|read or write own| OWN[(Own Scope)]
  Q -->|read-only query| S1[(scope:id · Concrete Scope)]
  Q -->|read-only query| ALL{scope:* · Virtual View}
  ALL --> S1
  ALL --> S2[(scope:id · Concrete Scope)]
  ALL --> S3[(scope:main · Coordinator Scope)]
  ALL -. "Provenance Envelope\n{scope_id, status, episode, excerpt}" .-> Q
```

| Term | Definition |
| --- | --- |
| **Scope (`scope:<id>`)** | One concrete chat's messages, decisions, and local artifact refs. Has an explicit authority status (`decided`, `active`, `exploratory`, `archived`) and a compact 1-line index card. |
| **Overarching Scope (`scope:*`)** | A **100% read-only virtual view** over all concrete scopes in a workspace (never materialized as a concatenated prompt). Queries run via cheap retrieval/fan-out across matching scopes. |
| **Provenance Envelope** | Required metadata wrapper returned on every cross-scope query hit: `{ scope_id, scope_title, status, episode_id, timestamp, excerpt }`, so the caller knows where each fact originated and can drill into `scope:<id>` verbatim. |
| **Scope Authority / Status** | Signal on each scope (`decided` > `active` > `exploratory` > `archived`) so `scope:*` queries distinguish settled decisions from earlier brainstorming. |
| **Write-Local, Promote-Explicitly** | Any scope may read `scope:<id>` or `scope:*`, but writes only to its own scope. Global facts and canonical links are promoted explicitly to the **Charter** or **Artifact Registry**. |
| **Charter** | The compact, authoritative goal, constraints, and settled decisions for a project (always loaded in the coordinator's prompt). |

---

## 3. Engine & Routing Terms

| Term | Definition |
| --- | --- |
| **Mode (0–3)** | Context-scoping strategy evaluated by the benchmark router: **Mode 0** (naive full-history control), **Mode 1** (orchestrator + scoped brief via `ask_model`), **Mode 2** (shared structured blackboard), **Mode 3** (rolling summary + active window). |
| **Slot** | Logical model role (`orchestrator`, `specialist`, `triage`, `summarizer`) independently mapped to any provider/model (`claude-cli`, `opencode-go`, OpenRouter, local). |
| **Artifact Registry** | Deterministic, compact index of files, URLs, PRs, commits, and Pages queried via cheap lookup (`ask-artifacts`) without pasting raw payloads into frontier context. |
| **Fail-Open Monitor Triage Gate** | 3-stage filter for non-human wakes: (1) `$0` SHA-256 diff to drop unchanged payloads, (2) cheap-model novelty triage, (3) **fail-open** escalation to the frontier model if triage errors or is uncertain. |
