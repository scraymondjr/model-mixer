// Types shared by the headless server and the thin UI client (types only, no logic).

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ToolDef {
  type: "function";
  function: { name: string; description?: string; parameters?: unknown };
}
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  /** Optional tool name on role "tool" messages. */
  name?: string;
  tool_calls?: ToolCall[];
}
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  response_format?: { type: "json_schema"; json_schema: object } | { type: "json_object" };
  /** Explicit JSON schema for the reply (claude-cli enforces it; openrouter keeps using response_format). */
  json_schema?: Record<string, unknown>;
  tool_choice?: "auto" | "required" | "none" | { type: "function"; function: { name: string } };
  max_tokens?: number;
  temperature?: number;
  cache_hint?: "auto";
  /** Stable conversation id (opencode-go sends it as x-opencode-session for routing + prompt caching). */
  session_id?: string;
}
export interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  cache_reported: boolean;
}
export interface ChatResult {
  text: string;
  tool_calls: ToolCall[];
  usage: Usage;
  latency_ms: number;
  ttft_ms: number | null;
  raw_request: unknown;
  raw_response: unknown;
}

export type Mode = 0 | 1 | 2 | 3;
export type SlotName = "main" | "specialist" | "cheap";
export type ProviderName = "mock" | "openrouter" | "claude-cli" | "opencode-go";
/** `mixed` (replay only) = use each slot's configured / overridden provider, no forcing. */
export type ReplayProvider = ProviderName | "mixed";

export interface SlotConfig {
  provider: ProviderName;
  model: string;
  /** Model id used when provider is switched to openrouter. */
  openrouter_model?: string;
  /** Model alias used when provider is claude-cli (sonnet | opus | haiku). */
  claude_model?: string;
  /** Model id used when provider is switched to opencode-go. */
  opencode_model?: string;
  price_in_per_m: number | null;
  price_cached_in_per_m: number | null;
  price_out_per_m: number | null;
  cache_ttl_s: number;
}
export interface Defaults {
  mode: Mode;
  window_turns: number;
  summary_target_tokens: number;
  max_delegations_per_turn: number;
  budget_usd: number;
  /** Mode 2: fold appended deltas into a new base snapshot once they exceed this (estimated tokens). */
  state_compact_delta_tokens: number;
  /** Mode 2: how state patches are produced. Only "extractor" is built (SPEC 6: build extractor first). */
  blackboard_update: "extractor" | "tool";
}
export interface ModelsConfig {
  slots: Record<SlotName, SlotConfig>;
  defaults: Defaults;
}

export interface Turn {
  index: number;
  role: "user" | "assistant";
  model?: string;
  slot?: SlotName;
  text: string;
  attachments?: string[];
}
export interface Session {
  id: string;
  created: string;
  mode: Mode;
  /** Human-readable label (UI/API only; never sent to models). */
  name?: string;
  scenario?: "A" | "B" | "C" | "D";
  /** Mode 1 only: Mode 1-forced (main writes the brief, the turn's scripted slot answers from it). */
  forced_delegation?: boolean;
  transcript: Turn[];
  attachments: Record<string, string>;
  /**
   * Mode 1: the orchestrator's (main's) append-only conversation after the system prompt, including
   * assistant tool_calls messages and role "tool" results. Later turns append after it so main's
   * prefix stays warm-cached. The visible transcript stays user/assistant only.
   */
  orchestrator_messages?: ChatMessage[];
  /** Number of transcript entries already mirrored into orchestrator_messages. */
  orchestrator_synced?: number;
  /** Mode 2: frozen base snapshot + append-only deltas + tombstones + materialized view. */
  blackboard?: BlackboardStore;
  /** Mode 3: rolling summary of the turns that left the active window. */
  summary?: RollingSummary;
  /** M5: deterministic registry of URLs / file paths / named code blocks seen in the session. */
  artifacts?: SessionArtifact[];
  /** M5: audit log of every monitor event (including dropped duplicates). */
  monitor_events?: MonitorEventRecord[];
  /** M5: sha256 of the last normalized payload per monitor source (stage 1 pre-filter). */
  monitor_hashes?: Record<string, string>;
  /** M5: concise notes the triage gate kept without interrupting the main model. */
  monitor_notes?: { ts: string; source: string; note: string }[];
}

// ---- M5 artifact registry + monitor triage gate ----
export type ArtifactKind =
  | "github_repo" | "github_pr" | "github_issue" | "github_actions_run" | "url" | "file_path" | "code_block";
export interface SessionArtifact {
  id: string;
  kind: ArtifactKind;
  label: string;
  /** Verbatim URL / path as first seen. */
  value: string;
  /** code_block only: the block body, verbatim. */
  content?: string;
  /** Short one-line excerpt of the text around the latest mention (helps lookups tell artifacts apart). */
  context?: string;
  /** Visible turn in which the artifact was last seen. */
  source_turn: number;
  source: "user" | "assistant" | "attachment" | "monitor";
  created_at: string;
  updated_at: string;
  /** Starts at 1; incremented when a code block's content changes. */
  version: number;
}
export type TriageDecision = "dropped_unchanged" | "ignore" | "note" | "escalate";
export interface MonitorEventRecord {
  id: string;
  ts: string;
  source: string;
  kind: string;
  label?: string;
  payload: string;
  payload_hash: string;
  decision: TriageDecision;
  /** The cheap triage failed or was uncertain, so the decision was coerced to "escalate". */
  fail_open?: boolean;
  reason: string;
  note?: string;
  urgency?: "low" | "medium" | "high";
  model?: string;
  provider?: ProviderName;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  latency_ms: number;
  /** Visible turn of the main-slot turn this event triggered. */
  escalated_turn?: number | null;
}

// ---- Mode 2 blackboard (SPEC section 6) ----
/**
 * Every list item carries an id and source_turn so add/update/tombstone work uniformly on every key
 * (SPEC lists constraints/open_questions/preferences as plain strings; here they are {id,text,source_turn}).
 */
export interface BbTextItem {
  id: string;
  text: string;
  source_turn: number;
}
export interface BbRuledOut extends BbTextItem {
  reason: string;
}
export interface BbHypothesis extends BbTextItem {
  status: "open" | "likely" | "unlikely";
  evidence: string;
}
export interface BbDecision extends BbTextItem {
  rationale: string;
}
export interface BbArtifact {
  id: string;
  name: string;
  kind: "code" | "doc" | "table" | "note";
  content: string;
  source_turn: number;
  updated_turn: number;
}
export interface Blackboard {
  version: 1;
  goal: string;
  constraints: BbTextItem[];
  confirmed_facts: BbTextItem[];
  ruled_out: BbRuledOut[];
  hypotheses: BbHypothesis[];
  decisions: BbDecision[];
  open_questions: BbTextItem[];
  artifacts: BbArtifact[];
  preferences: BbTextItem[];
  updated_turn: number;
}
export type BlackboardListKey =
  | "constraints" | "confirmed_facts" | "ruled_out" | "hypotheses" | "decisions" | "open_questions" | "artifacts" | "preferences";
export type BlackboardKey = "goal" | BlackboardListKey;
/** One extractor patch op. In stored deltas ops are normalized (ids assigned, values canonical). */
export interface PatchOp {
  op: "add" | "update" | "tombstone";
  key: BlackboardKey;
  id?: string;
  value?: unknown;
  reason?: string;
  source_turn: number;
}
export interface StateDelta {
  /** Visible turn whose extractor produced these ops. */
  turn: number;
  ops: PatchOp[];
}
/** A removed item, kept on disk forever (hidden from the materialized state and the prompt). */
export interface TombstoneRecord {
  key: BlackboardKey;
  id: string;
  previous_value: unknown;
  reason: string;
  source_turn: number;
}
export interface BlackboardStore {
  /** Canonical frozen state; only replaced by compaction. */
  base_snapshot: Blackboard;
  /** Last visible turn folded into base_snapshot (0 = empty initial state). */
  base_turn: number;
  /** Normalized deltas since base_snapshot, in turn order (append-only). */
  deltas: StateDelta[];
  tombstones: TombstoneRecord[];
  /** base_snapshot + deltas applied (tombstoned items removed). */
  materialized: Blackboard;
  compaction_count: number;
}

// ---- Mode 3 rolling summary ----
export interface RollingSummary {
  text: string;
  /**
   * Last VISIBLE turn number (1-based user turn; a visible turn = user message + assistant reply)
   * folded into the summary. The active window for turn N is visible turns N-window_turns..N-1,
   * which always start at covers_through_turn + 1 once the summary is up to date.
   */
  covers_through_turn: number;
  /** Estimated tokens (ceil(chars / 4)); always <= summary_target_tokens. */
  approx_tokens: number;
  /** Visible turn after which the summary was last refreshed (0 = never). */
  updated_at_turn: number;
}

/** ask_model tool arguments (SPEC section 6, field names verbatim). */
export interface AskModelArgs {
  slot: SlotName;
  task: string;
  brief: string;
  files?: string[];
  context_excerpt?: string;
  verbatim_constraints?: string[];
  output_format?: string;
}

// ---- Trace events (SPEC section 8) ----
interface BaseEvent {
  ts: string;
  session: string;
}
export interface UserTurnEvent extends BaseEvent {
  event: "user_turn";
  turn: number;
  text: string;
  attachments: string[];
}
export interface CallEvent extends BaseEvent {
  event: "call";
  turn: number;
  mode: Mode;
  role: "responder" | "orchestrator" | "specialist" | "extractor" | "summarizer" | "artifact_qa" | "triage";
  slot: SlotName;
  provider: ProviderName;
  model: string;
  request_messages: ChatMessage[];
  response_text: string;
  tool_calls: ToolCall[];
  usage: Usage;
  cached_pct: number;
  latency_ms: number;
  ttft_ms: number | null;
  // ---- Mode 1 extras (optional) ----
  /** Orchestrator hop index within the turn (0-based). */
  hop?: number;
  /** Specialist: 1-based index of the executed ask_model call within the turn. */
  delegation_index?: number;
  /** Specialist: the ask_model tool call that produced this call. */
  tool_call_id?: string;
  ask_model_args?: AskModelArgs;
  /** Specialist: the slot the orchestrator asked for, when Mode 1-forced overrode it. */
  slot_overridden_from?: string;
  /** Specialist: the reply started with "need_context:" (loop-back to the orchestrator). */
  need_context?: boolean;
  /** Specialist: file names in the brief that are not session attachments (skipped). */
  skipped_files?: string[];
  // ---- Mode 2 / Mode 3 extras (optional) ----
  /** Mode 2 responder: materialized state the responder saw (as of that call). */
  state_snapshot?: Blackboard;
  /** Mode 2 extractor: materialized state after its patch was applied. */
  state_after?: Blackboard;
  /** Mode 3: summary text the responder saw (responder) or the new summary (summarizer). */
  summary_text?: string;
  summary_covers_through_turn?: number;
  /** Mode 3 responder: visible turn numbers sent raw in the active window. */
  window?: number[];
}
export interface TurnSummaryEvent extends BaseEvent {
  event: "turn_summary";
  turn: number;
  mode: Mode;
  visible_slot: SlotName;
  calls: number;
  input_tokens: number;
  cached_input_tokens: number;
  cached_pct: number;
  cost_usd: number | null;
  cache_state: "cold" | "warm" | "post_ttl";
  /**
   * Mode 1 only. Plain: at least one ask_model call to a non-main slot was executed and its
   * (non need_context) answer fed main's final answer. Forced: the scripted slot produced the
   * visible answer from the brief (false when the orchestrator had to answer as a fallback).
   */
  delegated?: boolean;
  forced_delegation?: boolean;
  /** Mode 1 only: executed ask_model calls this turn (incl. need_context retries). */
  delegations?: number;
  /** Mode 1 only: ask_model calls refused because max_delegations_per_turn was reached. */
  delegations_refused?: number;
}
export interface ModeSwitchEvent extends BaseEvent {
  event: "mode_switch";
  turn: number;
  from: Mode;
  to: Mode;
  model_from?: string;
  model_to?: string;
  forced_from?: boolean;
  forced_to?: boolean;
}
export interface SessionRenameEvent extends BaseEvent {
  event: "session_rename";
  turn: number;
  from?: string;
  to: string;
  source: "rename" | "auto";
}
export interface ErrorEvent extends BaseEvent {
  event: "error";
  turn: number;
  message: string;
}
export interface StatePatchEvent extends BaseEvent {
  event: "state_patch";
  turn: number;
  mode: 2;
  /** Normalized ops actually applied (appended to the delta log). */
  ops: PatchOp[];
  /** Ops from the extractor that were not applied, with why. */
  rejected?: { op: unknown; error: string }[];
  /** Set when the extractor reply could not be parsed or the call failed (state unchanged). */
  error?: string;
  /** Updates on a missing id that were coerced into adds (nothing silently dropped). */
  coerced?: string[];
  /** The extractor was re-asked once after hard validation errors. */
  retried?: boolean;
  /** Extractor yielded nothing on a substantive turn; the deterministic structured fallback recorded the findings. */
  fallback?: boolean;
  /** Estimated tokens of all appended deltas after this patch. */
  delta_tokens: number;
  deltas: number;
}
export interface StateCompactEvent extends BaseEvent {
  event: "state_compact";
  turn: number;
  mode: 2;
  compaction_count: number;
  folded_deltas: number;
  folded_delta_tokens: number;
  threshold_tokens: number;
  base_tokens: number;
}
export interface SummaryUpdateEvent extends BaseEvent {
  event: "summary_update";
  turn: number;
  mode: 3;
  from_turn: number;
  covers_through_turn: number;
  previous_covers_through_turn: number;
  approx_tokens: number;
  /** The summarizer output exceeded summary_target_tokens and was cut by the harness. */
  trimmed: boolean;
}
/** Replay runner only: an idle gap beyond the cache TTL (Scenario D turn 29) was crossed. */
export interface IdleGapEvent extends BaseEvent {
  event: "idle_gap";
  /** Visible turns completed before the gap. */
  turn: number;
  /** Scenario marker number (e.g. 29). */
  marker: number;
  /** Slot whose cache_ttl_s the gap exceeds (the next scripted slot). */
  slot: SlotName | null;
  cache_ttl_s: number;
  /** true: mock cache was cleared instantly; false: the runner really waited. */
  simulated: boolean;
  waited_ms: number;
  /** Cache state label applied to every later turn. */
  cache_state: "post_ttl";
}
export interface MonitorTraceEvent extends BaseEvent {
  event: "monitor_event";
  turn: number;
  record: MonitorEventRecord;
}
export type TraceEvent =
  | MonitorTraceEvent | IdleGapEvent | UserTurnEvent | CallEvent | TurnSummaryEvent | ModeSwitchEvent | SessionRenameEvent | ErrorEvent
  | StatePatchEvent | StateCompactEvent | SummaryUpdateEvent;

// ---- HTTP API payloads ----
export interface ConfigResponse {
  slots: Record<SlotName, SlotConfig & { available: boolean }>;
  defaults: Defaults;
  providers: Record<ProviderName, { available: boolean }>;
}
export interface TurnRequest {
  text: string;
  slot?: SlotName;
  attachments?: string[];
}
export interface TurnResponse {
  turn: number;
  reply: Turn;
  summary: TurnSummaryEvent;
  /** Mode 2: the blackboard after this turn's patch (and compaction). */
  blackboard?: BlackboardStore;
  /** Mode 3: the rolling summary after this turn's refresh. */
  rolling_summary?: RollingSummary;
}

// ---- M5 API payloads ----
export interface ArtifactsResponse {
  artifacts: SessionArtifact[];
}
export interface AskArtifactsResponse {
  answer: string;
  matched_ids: string[];
  usage: Usage;
  latency_ms: number;
  model: string;
  provider: ProviderName;
}
export interface MonitorEventRequest {
  source: string;
  kind: string;
  payload: string;
  label?: string;
}
export interface MonitorEventResponse {
  event: MonitorEventRecord;
  reply?: TurnResponse;
}
export interface MonitorEventsResponse {
  events: MonitorEventRecord[];
  notes: NonNullable<Session["monitor_notes"]>;
}

// ---- Scenario E (M5) benchmark summary: data/replays/scenario-E-latest.json ----
export interface M5StrategyTotals {
  strategy: "naive" | "m5";
  /** Calls on the main (Opus) slot. */
  main_turns: number;
  cheap_calls: number;
  total_calls: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reread_per_written: number | null;
  est_cost_usd: number;
  actual_cost_usd: number;
  total_latency_ms: number;
  trace_file: string;
}
export interface M5EventResult {
  n: number;
  source: string;
  expected: "routine" | "escalate";
  decision: TriageDecision | "naive_turn";
  fail_open: boolean;
  reason: string;
  input_tokens: number;
  cost_usd: number | null;
  latency_ms: number;
  escalated_turn: number | null;
}
export interface M5LookupResult {
  question: string;
  expected: string;
  naive: { exact_match: boolean; latency_ms: number; input_tokens: number; est_cost_usd: number; answer: string };
  m5: { exact_match: boolean; latency_ms: number; input_tokens: number; est_cost_usd: number; answer: string };
}
export interface M5ReplaySummary {
  scenario: "E";
  title: string;
  mock: boolean;
  run_at: string;
  models: Record<SlotName, string>;
  providers: Record<SlotName, ProviderName>;
  naive: M5StrategyTotals;
  m5: M5StrategyTotals;
  comparison: { opus_turns_saved: number; cost_savings_pct: number | null; input_token_savings_pct: number | null };
  triage: {
    events_total: number;
    dropped_unchanged: number;
    routine_handled: number;
    escalations_total: number;
    expected_escalations: number;
    escalation_recall: number;
    false_negatives: number;
    false_positives: number;
    fail_open_count: number;
    events: M5EventResult[];
  };
  artifact_lookups: {
    accuracy_naive: number;
    accuracy_m5: number;
    questions: M5LookupResult[];
  };
}

// ---- M6: Scoped Contexts (scope:<id>, read-only scope:*), Provenance Envelope, Scenario F ----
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
  /** Normalized as "scope:<slug>", e.g. "scope:main", "scope:backend-decision". */
  id: string;
  title: string;
  status: ScopeStatus;
  /** Compact 1-line index card. */
  summary: string;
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

/** Provenance Envelope: where a cross-scope fact came from (drill into scope:<id> for the verbatim episode). */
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

export interface ScopeQueryRequest {
  target: string;
  question: string;
  callerScopeId?: string;
  mode?: "cheap" | "verbatim";
  topK?: number;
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

export interface ScopesIndexResponse {
  scopes: ScopeIndexCard[];
  charter: PromotedFact[];
  /** Promoted artifact links (Artifact Registry). */
  registry: PromotedFact[];
}

export interface ScopeEpisodeResponse {
  scope_id: string;
  episode_id: string;
  messages: ScopeMessage[];
}

export interface M6StrategyTotals {
  strategy: "control" | "m6";
  calls: number;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  latency_ms: number;
}

export interface M6QuerySide {
  answer: string;
  recall_hits: number;
  recall_total: number;
  provenance_pass: boolean;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  latency_ms: number;
}

export interface M6QueryResult {
  id: "Q1" | "Q2" | "Q3" | "Q4" | "Q5";
  kind: "authority_conflict" | "cross_scope_recall" | "archived_suppression" | "cross_scope_synthesis";
  question: string;
  expected_scopes: string[];
  m6_hits: ProvenanceHit[];
  m6_conflicts: ScopeConflict[];
  control: M6QuerySide;
  m6: M6QuerySide;
}

export interface M6ReplaySummary {
  scenario: "F";
  title: string;
  mock: boolean;
  run_at: string;
  models: Record<SlotName, string>;
  providers: Record<SlotName, ProviderName>;
  fixture: { scopes: number; episodes: number; messages: number; approx_tokens: number };
  control: M6StrategyTotals;
  m6: M6StrategyTotals;
  /** Percent change of M6 vs Control (negative = M6 uses less). */
  comparison: { tokens_in_delta_pct: number | null; tokens_out_delta_pct: number | null; cost_delta_pct: number | null; latency_delta_pct: number | null };
  /** 0-100 percentages and booleans for the M6 virtual view. */
  metrics: { recall_accuracy: number; provenance_accuracy: number; authority_conflict_pass: boolean; read_only_guard_pass: boolean };
  control_metrics: { recall_accuracy: number; provenance_accuracy: number; authority_conflict_pass: boolean };
  queries: M6QueryResult[];
}

// ---- Scenarios (SCENARIOS.md) ----
export interface ScenarioTurn {
  n: number;
  /** Suggested slot; null for idle markers. */
  slot: SlotName | null;
  text: string;
  /** Names of scenario attachments to attach on this turn. */
  attachments?: string[];
  /** Checkpoint labels from SCENARIOS.md, for the human tester. */
  checkpoints?: string[];
  /** Idle marker: wait past the cache TTL before continuing (no user turn). */
  idle?: boolean;
  /** Scenario D part 2 (spin-out) turn. */
  part?: 1 | 2;
}
export interface Scenario {
  id: "A" | "B" | "C" | "D";
  title: string;
  attachments: Record<string, string>;
  turns: ScenarioTurn[];
}
export interface ScenarioHint {
  scenario: Scenario["id"] | null;
  /** Number of scripted user turns already sent. */
  done: number;
  total: number;
  turn: ScenarioTurn | null;
  /** An idle marker sits between the last sent turn and `turn`. */
  idle_before: ScenarioTurn | null;
}

export interface SessionListItem {
  id: string;
  created: string;
  name?: string;
  mode: Mode;
  forced_delegation: boolean;
  turns: number;
  scenario?: Scenario["id"];
}
export interface SessionTotals {
  calls: number;
  visible_turns: number;
  input_tokens: number;
  cached_input_tokens: number;
  cached_pct: number;
  output_tokens: number;
  cost_usd: number | null;
  calls_per_visible_turn: number;
  /** Sum of per-call latency_ms (hops run sequentially). */
  wall_time_ms: number;
}

// ---- Replay runner + scoreboard (SPEC sections 9, 10a) ----
export type CacheState = "cold" | "warm" | "post_ttl";
/** "1-forced" = Mode 1 with forced delegation. */
export type ReplayMode = "0" | "1" | "1-forced" | "2" | "3";
export interface CheckpointResult {
  id: string;
  description: string;
  passed: boolean;
  turns: number[];
}
export interface ReplayModeSummary {
  mode: ReplayMode;
  scenario: Scenario["id"];
  cache_state: CacheState;
  mock: boolean;
  run_at: string;
  /** Model id per slot used in this run. */
  models: Record<SlotName, string>;
  /** Provider per slot used in this run (identifies mixed-provider runs). */
  providers?: Record<SlotName, ProviderName>;
  visible_turns: number;
  total_calls: number;
  calls_per_visible_turn: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  /** input_tokens / output_tokens (2 decimals): input tokens read per output token written. null when no output. */
  reread_per_written: number | null;
  cached_pct: number;
  median_latency_ms: number;
  p90_latency_ms: number;
  /** Actual dollars from the trace (0 for mock). */
  total_cost_usd: number;
  /** Reference estimate at cached per-M rates, all calls counted. Meaningful for mock runs too. */
  est_cost_usd: number;
  /** Percent of Mode 0 cost (100 = same). Actual cost when Mode 0's is > 0, else the estimate. null without a Mode 0 run. */
  cost_vs_mode0_pct: number | null;
  est_cost_vs_mode0_pct: number | null;
  input_tokens_vs_mode0_pct: number | null;
  /** Mode 1 / 1-forced only: fraction of visible turns with delegated: true. */
  delegation_rate: number | null;
  checkpoints_passed: number;
  checkpoints_total: number;
  cost_per_passed_checkpoint: number | null;
  est_cost_per_passed_checkpoint: number | null;
  trace_file: string;
}
export interface ReplayScenarioSummary {
  scenario: Scenario["id"];
  title: string;
  cache_state: CacheState;
  mock: boolean;
  run_at: string;
  modes: ReplayModeSummary[];
}
export interface ReplayRunRequest {
  scenario?: Scenario["id"] | "all";
  modes?: string[];
  forced_delegation?: boolean;
  cache?: CacheState;
  mock?: boolean;
  provider?: ReplayProvider;
  /** Per-slot overrides, values "provider:model" (e.g. "opencode-go:glm-5.3-flash"). */
  slots?: Partial<Record<SlotName, string>>;
}
export interface ReplaysResponse {
  scenarios: ReplayScenarioSummary[];
}
