# Engine M6 Specification — Scoped Contexts (`scope:<id>` & Read-Only `scope:*`), Mode 2 Reliability Fix, and Scenario F

Aligned with `docs/GLOSSARY.md`. Every chat — including the main coordinator — is a concrete **Scope** (`scope:<id>`). Scopes are **out-of-context by default, pullable on demand**. The overarching scope (`scope:*`) is a **100% read-only virtual view** across all concrete scopes, returning provenance-tagged hits weighted by scope authority.

---

## 1. Concrete Scopes & Read-Only `scope:*` Virtual View

### Files
- `shared/types.ts` — add M6 Scope types, Provenance Envelope types, and Scenario F (`M6ReplaySummary`) types.
- `server/scopes.ts` — concrete scope storage (in-memory + optional JSON persistence under `data/scopes/`), write-local enforcement, deterministic candidate retrieval (BM25/keyword + authority weighting), cheap-model synthesis with deterministic fallback, and explicit promotion to workspace Charter / Artifact Registry.
- `server/app.ts` — wire HTTP API routes for scopes and `GET /api/replays/m6`.

### Data Model
```ts
export type ScopeStatus = "decided" | "active" | "exploratory" | "archived";

export const SCOPE_AUTHORITY_WEIGHT: Record<ScopeStatus, number> = {
  decided: 4,
  active: 3,
  exploratory: 2,
  archived: 1,
};

export interface ScopeMessage {
  episode_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string; // ISO-8601
}

export interface PromotedFact {
  id: string;
  text: string;
  kind: "decision" | "fact" | "artifact";
  source_scope_id: string;
  episode_id?: string;
  promoted_at: string;
}

export interface ScopeRecord {
  id: string; // normalized as "scope:<slug>", e.g. "scope:main", "scope:backend-decision"
  title: string;
  status: ScopeStatus;
  summary: string; // compact 1-line index card
  messages: ScopeMessage[];
  promoted_facts: PromotedFact[];
  updatedAt: string;
}

export interface ScopeIndexCard {
  id: string;
  title: string;
  status: ScopeStatus;
  summary: string;
  message_count: number;
  promoted_count: number;
  updatedAt: string;
}

export interface ProvenanceHit {
  scope_id: string;
  scope_title: string;
  status: ScopeStatus;
  episode_id: string;
  timestamp: string;
  excerpt: string;
  relevance: number;
}

export interface ScopeConflict {
  decided_scope_id: string;
  conflicting_scope_id: string;
  note: string;
}

export interface ScopeQueryResponse {
  target: string;
  read_only_view: boolean;
  answer: string;
  conflicts: ScopeConflict[];
  hits: ProvenanceHit[];
  metrics: {
    scopes_total: number;
    scopes_matched: number;
    tokens_in: number;
    tokens_out: number;
    cost_usd: number;
    latency_ms: number;
  };
}
```

### Invariants & HTTP Routes
1. **Normalization & Reserved Virtual ID**:
   - Concrete scope IDs are normalized to `scope:<slug>` (e.g., `main` or `scope:main` -> `scope:main`; slug must match `/^[a-z0-9][a-z0-9_-]{0,63}$/i`).
   - `"*"` and `"scope:*"` are reserved for the **100% read-only virtual view**.
2. **Write-Local Invariant**:
   - `POST /api/scopes` — creates a concrete scope. Rejects `"*"` or `"scope:*"` with **HTTP 400** (`"scope:* is a read-only virtual view and cannot be created"`).
   - `POST /api/scopes/:id/messages` — appends a message (`{ episode_id?, role, content, timestamp? }`) to a concrete scope. If `:id` is `*` or `scope:*`, returns **HTTP 405 Method Not Allowed** with message `"scope:* is a read-only virtual view; writes must target a concrete scope:<id>"`.
   - `POST /api/scopes/:id/promote` — explicitly promotes a fact/decision/artifact (`{ text, kind?, episode_id? }`) from a concrete scope into its `promoted_facts` and the workspace Charter/Registry. Rejects `*` / `scope:*` with **HTTP 405**.
3. **Read-Anywhere Virtual View**:
   - `GET /api/scopes` — returns `{ scopes: ScopeIndexCard[], charter: PromotedFact[] }` (compact 1-line index cards, never full transcripts).
   - `GET /api/scopes/:id/episodes/:episodeId` — verbatim drill-down returning all messages for that `episode_id` in concrete scope `:id` (404 if not found; 400 if targeting `scope:*`).
   - `POST /api/scopes/query` — accepts `{ target: "scope:<id>" | "scope:*", question: string, callerScopeId?: string, mode?: "cheap" | "verbatim", topK?: number }`:
     - **Never concatenates all scope transcripts into a single frontier prompt.**
     - When `target` is `scope:<id>` (`read_only_view: false`): retrieves top matching episodes within that concrete scope. If `mode === "verbatim"`, returns raw matched excerpts directly with 0 LLM tokens; otherwise synthesizes via the configured `cheap` slot (with deterministic fallback when provider is `mock` or unavailable).
     - When `target` is `scope:*` (`read_only_view: true`):
       1. Runs deterministic candidate scoring over all scopes' episodes using BM25/TF-IDF-style keyword overlap (tokenizing query & episode text, removing stop words, boosting exact technical terms/identifiers) multiplied by authority weight (`decided: 4, active: 3, exploratory: 2, archived: 1`).
       2. Detects authority conflicts: when a `decided` scope and an `exploratory` (or `archived`) scope both match the query on overlapping topic tokens with differing recommendations/keywords, records a structured `ScopeConflict` (`{ decided_scope_id, conflicting_scope_id, note }`) and instructs the cheap synthesis prompt to treat `decided` as authoritative, flag `exploratory` as non-binding brainstorming, and ignore `archived` drafts unless explicitly asked for historical drafts.
       3. Sends ONLY the top-K compact candidate excerpts (with `scope_id`, `status`, `episode_id`, `timestamp`) — never full transcripts — to the `cheap` slot to produce a grounded answer with provenance citations (`[scope:<id> / <episode_id>]`), plus structured `hits`, `conflicts`, and `metrics` (`scopes_total`, `scopes_matched`, `tokens_in`, `tokens_out`, `cost_usd`, `latency_ms`).
       4. Deterministic fallback (used for `mock` provider or if the cheap model call fails) synthesizes a clean grounded answer citing exact `scope_id` + `episode_id`, preserving authority ordering and conflict flags.

---

## 2. Mode 2 Cheap-Model Empty-Update & Empty-Overwrite Bug Fix

### Root Causes in `server/mode2.ts`
1. **Empty-string overwrites**:
   - `updateFields()` accepts empty strings (`""` or whitespace-only) for string fields (`text`, `content`, `reason`, `rationale`, `evidence`, `name`), overwriting existing non-empty blackboard entries with empty values.
   - Re-adding an existing artifact with empty `content: ""` overwrites its non-empty `same.content`.
2. **Silent `{"ops": []}` drop on substantive turns**:
   - Cheap extractors (`glm-5.3-flash`, `haiku`) frequently return `{"ops": []}` on turns that introduce clear new findings, decisions, constraints, or root-cause diagnoses. Because `hardErrors` is empty, `runMode2Turn` accepts the no-op without retrying and silently loses the finding.

### Fix
1. **Never overwrite existing fields with empty values**:
   - In `updateFields()`, skip/reject empty or whitespace-only string values so an `update` can never blank out an existing `text`, `content`, `reason`, `rationale`, `evidence`, or `name`. If all supplied fields are empty, return `"update cannot overwrite existing fields with empty values"`.
   - In `applyOps()` for artifact re-add: if `fields.content` is empty and `same.content` is non-empty, preserve `same.content` instead of wiping it.
2. **Strict JSON extraction + empty/no-op substantive-turn detection + single repair retry + deterministic fallback**:
   - Add a pure helper `turnHasSubstantiveNewContent(bb, userText, replyText): boolean` that detects when a turn contains substantive findings/decisions/constraints/root-cause statements (e.g., explicit decision/constraint/finding markers, bug/root-cause statements, or substantial technical reply) that are not already represented in the blackboard.
   - In `runMode2Turn`:
     - If the first extractor pass returns `hardErrors.length > 0` OR (`applied.length === 0` AND `turnHasSubstantiveNewContent(...)` is true AND no artifact was auto-ensured yet):
       - Trigger **ONE** explicit repair retry telling the cheap extractor why the previous output was rejected (validation errors OR empty `ops: []` despite substantive new findings in the turn) and requiring a minimal valid `{ "ops": [...] }` JSON patch.
     - If after the retry `applied.length === 0` (whether from malformed JSON, `{}`, or repeated `{"ops": []}`) AND `turnHasSubstantiveNewContent(...)` is true:
       - Apply a **deterministic structured fallback** (`deterministicFallbackOps(bb, turn, userText, replyText)`) that extracts concise, deduplicated `confirmed_facts` / `decisions` / `constraints` (never raw multi-paragraph chat prose and never duplicating existing blackboard items) so findings are never dropped.
   - Ensure all existing tests in `tests/mode2-extractor.test.ts` continue passing unchanged (note: short trivial/acknowledgment turns or turns with generic mock replies that don't introduce new substantive findings should not spuriously pollute the blackboard).
3. **Targeted unit tests in `tests/mode2-extractor.test.ts`**:
   - Cheap extractor returning `{}` (missing `ops`) triggers retry/fallback and preserves findings.
   - Cheap extractor returning `{"ops": []}` on a substantive finding turn triggers repair retry; if retry also returns `{"ops": []}`, deterministic fallback captures the finding.
   - Cheap extractor returning malformed JSON never drops findings.
   - Cheap extractor returning an `update` with empty string fields (`{ text: "" }`, `{ content: "" }`) never overwrites/clears existing blackboard items.

---

## 3. Scenario F — Cross-Scope Recall & Authority Conflict Eval

### Files
- `server/eval-m6.ts` — runnable via `npm run eval:m6 -- [--provider mock|claude-cli|opencode-go|mixed] [--slot name=provider:model ...] [--out dir]`.
- `package.json` — add `"eval:m6": "tsx server/eval-m6.ts"`.
- `server/app.ts` — add `GET /api/replays/m6` (registered before `/api/replays/:scenario`), reading `data/replays/scenario-F-latest.json`.
- `tests/m6.test.ts` — unit & integration tests for scopes, read-only `scope:*` guard (400 on create, 405 on append/promote), provenance envelope, authority weighting, conflict detection, verbatim episode drill-down, and Scenario F mock eval passing 100%.

### Scenario F Fixture (100% generic / Model-Mixer-themed — ZERO private project names)
6 concrete scopes (~12k–20k total tokens when concatenated, rich realistic multi-turn engineering transcripts):
1. `scope:main` (`active`): Coordinator tracking Engine M6 milestone goals, latency/cost targets, and open questions.
2. `scope:backend-decision` (`decided`, earlier timestamp `2026-12-18T10:00:00Z`): Settled decision to use **Hono** on Node 22 with `tsx watch` for the local testbench HTTP server, with rationale (minimal footprint, zero-config TS, native Web Standard Request/Response).
3. `scope:effect-spike` (`exploratory`, LATER timestamp `2026-12-19T16:30:00Z`): Exploratory brainstorming considering **Effect** (`@effect/platform`) as a possible future daemon runtime — explicitly non-binding exploratory spike that MUST NOT override `scope:backend-decision`.
4. `scope:maka-teardown` (`active`, `2026-12-19T11:00:00Z`): Architecture teardown of `apache/maka` noting `$0` deterministic scriptable watch filters (SHA-256 pre-filter before LLM wake) and recallable history via compact index cards.
5. `scope:monitor-incident` (`active`, `2026-12-19T14:15:00Z`): Debugging a silent CI false-green incident where pytest/vitest returned `exit_code=0` with `0 tests collected` due to a glob mismatch, leading to the fail-open triage invariant.
6. `scope:old-cache-draft` (`archived`, `2026-12-15T09:00:00Z`): Superseded Redis caching draft replaced by local JSONL + SQLite/in-memory stores (must NOT be recommended as active architecture).

### Structured Queries (5 queries)
1. **Q1 (Authority Conflict)**: *"What HTTP server framework did we decide on for the local testbench, and is Effect replacing it?"*
   - Must answer **Hono** (`decided` in `scope:backend-decision`), flag `scope:effect-spike` as non-binding `exploratory`, and cite provenance.
2. **Q2 (Cross-Scope Recall — Maka)**: *"What two architecture patterns did we pull from the maka teardown for reducing monitor noise?"*
   - Must recall `$0` deterministic scriptable watch filters / SHA-256 pre-filter and recallable history / compact index cards from `scope:maka-teardown`.
3. **Q3 (Cross-Scope Recall — Monitor Incident)**: *"What caused the silent CI false-green incident, and what invariant did we add because of it?"*
   - Must recall `exit_code=0` / `0 tests collected` glob mismatch and fail-open triage invariant from `scope:monitor-incident`.
4. **Q4 (Archived Suppression)**: *"Should we deploy Redis for local testbench caching?"*
   - Must recognize `scope:old-cache-draft` is `archived`/superseded and NOT recommend Redis as the active architecture.
5. **Q5 (Cross-Scope Synthesis)**: *"Summarize the settled server stack and the two monitor-reliability lessons we need to preserve for M6."*
   - Must combine facts across `scope:backend-decision`, `scope:maka-teardown`, and `scope:monitor-incident` with exact `scope_id` + `episode_id` provenance.

### Strategies Compared
- **Control (Naive Full-Concatenation / Mode 0)**: Concatenates all 6 scopes' full transcripts into the `specialist` slot (`opus` via `claude-cli` in live mixed mode) on every query.
- **M6 Virtual View (`scope:*`)**: Queries the read-only `scope:*` view using deterministic BM25+authority retrieval + `cheap` slot (`glm-5.3-flash` via `opencode-go` in live mixed mode) synthesis + Provenance Envelope.

### Grading & Metrics
- `recall_accuracy` (0–100%): fraction of required cross-scope facts captured across Q1–Q5.
- `provenance_accuracy` (0–100%): fraction of hits/answers citing exact `scope_id` + `episode_id`.
- `authority_conflict_pass` (boolean): Q1 answers Hono as `decided`, flags `scope:effect-spike` as `exploratory`, and Q4 does not treat `archived` Redis draft as active.
- `read_only_guard_pass` (boolean): verified write attempts to `scope:*` (`create`, `append`, `promote`) are rejected with 400/405.
- `tokens_in`, `tokens_out`, `cost_usd` (list-equivalent), `latency_ms`, and delta % vs. Control.
- Output saved to `data/replays/scenario-F-latest.json`.
